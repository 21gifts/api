#!/usr/bin/env node
/**
 * Tests of release.mjs with real git repositories and a stand-in for GitHub.
 * No network and no extra packages.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { FILE as RUNS } from '../heavy-runs/list.mjs';
import { FILE as TIMES } from '../response-times/update.mjs';
import { LISTS, main } from './release.mjs';

/** A clone with develop one commit ahead of main, both also on its origin. */
function repository(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clone = path.join(root, 'clone');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
  const user = ['-c', 'user.name=test', '-c', 'user.email=test@example.com'];
  const git = (...args) =>
    execFileSync('git', [...user, ...args], { cwd: clone, env, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'develop', path.join(root, 'origin')], {
    env,
  });
  fs.mkdirSync(clone);
  git('init', '-q', '-b', 'develop');
  git('remote', 'add', 'origin', path.join(root, 'origin'));
  /** Commits files on a branch and pushes it. */
  const commit = (branch, files) => {
    // Before the first commit there is no branch to check out.
    if (git('branch', '--show-current') !== branch) git('checkout', '-q', branch);
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(clone, file)), { recursive: true });
      fs.writeFileSync(path.join(clone, file), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'x');
    git('push', '-q', 'origin', branch);
    return git('rev-parse', 'HEAD');
  };
  commit('develop', { 'src/a.ts': '1', [RUNS]: '1', [TIMES]: '1' });
  git('branch', 'main');
  git('push', '-q', 'origin', 'main');
  commit('develop', { 'src/a.ts': '2', [RUNS]: '2' });

  const calls = [];
  const pulls = [];
  /** What the script asks of gh, done in the origin. */
  const gh = (...args) => {
    calls.push(args.slice(0, 2).join(' '));
    const value = (name) =>
      args.filter((arg) => arg.startsWith(`${name}=`)).map((arg) => arg.slice(name.length + 1));
    const option = (name) => args[args.indexOf(name) + 1];
    if (args[0] === 'api' && args[1].endsWith('/git/commits')) {
      const parents = value('parents[]').flatMap((parent) => ['-p', parent]);
      return git('commit-tree', ...value('tree'), ...parents, '-m', ...value('message'));
    }
    if (args[0] === 'api') {
      git('push', '-q', 'origin', `${value('sha')}:${value('ref')}`);
      return '';
    }
    if (args[1] === 'list') return JSON.stringify(pulls);
    if (args[1] === 'create') {
      pulls.push({ number: 1, headRefName: option('--head'), isCrossRepository: false });
      return `${option('--title')}\n${option('--body')}`;
    }
    return '';
  };
  const run = (command, name = git('branch', '--show-current')) => {
    git('fetch', '-q', 'origin');
    const lines = [];
    const rest = { check: ['HEAD', name], results: ['origin/develop'] }[command] ?? [];
    const code = main([command, ...rest], {
      root: clone,
      gh,
      log: (line) => lines.push(line),
    });
    return { code, text: lines.join('\n') };
  };
  /** Checks out the branch of the open release. */
  const checkout = () => {
    git('fetch', '-q', 'origin');
    git('checkout', '-q', pulls[0].headRefName);
    return pulls[0].headRefName;
  };
  /** Merges the open release into main, as GitHub does. */
  const release = () => {
    const branch = checkout();
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', '--no-edit', branch);
    git('push', '-q', 'origin', 'main');
    pulls.length = 0;
  };
  return { calls, checkout, commit, git, pulls, release, run };
}

test('the lists of a release are those of the scripts', () => {
  assert.deepEqual(LISTS, [RUNS, TIMES]);
});

test('a release stays at its commit while develop moves on', (t) => {
  const { calls, checkout, commit, git, pulls, run } = repository(t);
  const source = git('rev-parse', 'develop');
  const opened = run('open');
  assert.equal(opened.code, 0, opened.text);
  assert.match(opened.text, new RegExp(`1 new commit\\(s\\), up to ${source}`));
  assert.equal(pulls[0].headRefName, `release/${source.slice(0, 12)}`);
  // GitHub starts no checks for what a workflow opens.
  assert.ok(calls.indexOf('workflow run') < calls.indexOf('pr create'));

  const branch = checkout();
  assert.equal(git('rev-parse', 'HEAD^{tree}'), git('rev-parse', `${source}^{tree}`));
  assert.equal(git('rev-parse', 'HEAD^1', 'HEAD^2'), `${source}\n${git('rev-parse', 'main')}`);
  assert.equal(run('check').code, 0);

  const head = git('rev-parse', 'HEAD');
  commit('develop', { 'src/a.ts': '3', [RUNS]: '3', 'package.json': '{}' });
  assert.match(run('open').text, /^#1 from release\/.* stays as it is$/);
  assert.equal(git('rev-parse', `origin/${branch}`), head);
  git('checkout', '-q', branch);
  assert.deepEqual(run('check'), { code: 0, text: `a release of ${source}` });
});

test('a release changes the lists of results and nothing else', (t) => {
  const { checkout, commit, run } = repository(t);
  run('open');
  const branch = checkout();
  commit(branch, { [RUNS]: 'r', [TIMES]: 'r' });
  assert.equal(run('check').code, 0);
  commit(branch, { 'src/a.ts': '4' });
  const { code, text } = run('check');
  assert.equal(code, 1);
  assert.match(text, /^no release of .*\n- differs from its commit of develop: src\/a\.ts$/);
});

test('a release keeps its commit: newer code would be under old results', (t) => {
  const { checkout, commit, git, run } = repository(t);
  run('open');
  const branch = checkout();
  commit('develop', { 'src/a.ts': '3' });
  git('checkout', '-q', branch);
  git('merge', '-q', '--no-edit', 'develop');
  const { code, text } = run('check');
  assert.equal(code, 1);
  assert.match(text, /\n- holds newer commits of develop: its results are of other code\n/);
  // The same head under another name is no release either.
  assert.match(run('check', 'feature').text, /^refused: feature is no release/);
  const feature = commit('develop', { 'src/a.ts': '4' });
  git('checkout', '-q', branch);
  assert.match(run('check', `release/${feature.slice(0, 12)}`).text, /^refused: .* does not hold/);
  // A commit that is not on develop.
  const own = git('rev-parse', 'HEAD');
  assert.match(run('check', `release/${own.slice(0, 12)}`).text, /is no commit of develop$/);
});

test('main merged into develop changes no open release and stops no next one', (t) => {
  const { checkout, commit, git, pulls, release, run } = repository(t);
  run('open');
  release();
  commit('develop', { 'src/a.ts': '3' });
  run('open');
  const branch = checkout();
  commit(branch, { [RUNS]: 'r' });
  git('checkout', '-q', 'develop');
  git('merge', '-q', '--no-edit', 'main');
  commit('develop', { 'src/a.ts': '5' });
  git('checkout', '-q', branch);
  assert.equal(git('merge-base', '--all', 'HEAD', 'develop').split('\n').length, 2);
  assert.equal(run('check').code, 0, run('check').text);

  release();
  assert.equal(git('merge-base', '--all', 'main', 'develop').split('\n').length, 2);
  const opened = run('open');
  assert.equal(opened.code, 0, opened.text);
  checkout();
  assert.equal(run('check').code, 0, run('check').text);

  // The last release is taken back on main: the next one must not bring it again unnoticed.
  git('checkout', '-q', 'main');
  git('revert', '--no-edit', '-m', '1', 'HEAD');
  git('push', '-q', 'origin', 'main');
  checkout();
  assert.match(run('check').text, /\n- main has changes that develop lacks: src\/a\.ts$/);
  pulls.length = 0;
  assert.equal(run('open').text, 'refused: main has changes that develop lacks: src/a.ts');
});

test('a file that main deleted does not come back unnoticed', (t) => {
  const { git, run } = repository(t);
  git('checkout', '-q', 'main');
  git('rm', '-q', 'src/a.ts');
  git('commit', '-q', '-m', 'x');
  git('push', '-q', 'origin', 'main');
  assert.equal(run('open').text, 'refused: main has changes that develop lacks: src/a.ts');
});

test('the next release has no conflict with the results of the last one', (t) => {
  const { checkout, commit, git, release, run } = repository(t);
  run('open');
  commit(checkout(), { [RUNS]: 'r' });
  commit('develop', { 'src/a.ts': '3', [RUNS]: '3' });
  release();
  assert.equal(git('show', 'main:src/a.ts'), '2');
  assert.equal(git('show', `main:${RUNS}`), 'r');

  assert.equal(run('open').code, 0);
  checkout();
  assert.equal(run('check').code, 0);
  release();
  assert.equal(git('rev-parse', 'main^{tree}'), git('rev-parse', 'develop^{tree}'));
  assert.equal(run('open').text, 'no commits on develop beyond main');
});

test('a release drops no change that only main has', (t) => {
  const { checkout, commit, git, pulls, run } = repository(t);
  run('open');
  const branch = checkout();
  commit('main', { 'src/fix.ts': '1' });
  git('checkout', '-q', branch);
  assert.match(
    run('check').text,
    /main moved on.*\n- main has changes that develop lacks: src\/fix/,
  );

  pulls.length = 0;
  commit('develop', { 'src/a.ts': '3' });
  const refused = run('open');
  assert.equal(refused.code, 1);
  assert.match(refused.text, /^refused: main has changes that develop lacks: src\/fix\.ts$/);
  assert.equal(pulls.length, 0);
});

test('an open release of develop itself stays, one of a fork does not count', (t) => {
  const { pulls, run } = repository(t);
  pulls.push({ number: 7, headRefName: 'develop', isCrossRepository: false });
  assert.match(run('open').text, /^#7 from develop into main is open/);
  pulls[0].isCrossRepository = true;
  run('open');
  assert.equal(pulls.length, 2);
});

test('a closed release of the same commit goes on with its results', (t) => {
  const { calls, checkout, commit, git, pulls, run } = repository(t);
  run('open');
  const head = commit(checkout(), { [RUNS]: 'r' });
  pulls.length = 0;
  calls.length = 0;
  assert.equal(run('open').code, 0);
  assert.deepEqual(calls, ['pr list', 'workflow run', 'pr create']);
  assert.equal(git('rev-parse', `origin/${checkout()}`), head);
});

test('a closed release from before the last one is not opened again', (t) => {
  const { calls, commit, git, pulls, release, run } = repository(t);
  run('open');
  const [first] = pulls;
  pulls.length = 0;
  commit('develop', { 'src/a.ts': '3' });
  run('open');
  const { headRefName } = pulls[0];
  // The older one is taken up again and merged.
  pulls[0] = first;
  release();
  calls.length = 0;
  assert.match(run('open').text, new RegExp(`^refused: ${headRefName} is from before`));
  assert.deepEqual(calls, ['pr list']);
  git('push', '-q', 'origin', '--delete', headRefName);
  assert.equal(run('open').code, 0);
});

test('a merge of main into develop brings no results of a release', (t) => {
  const { checkout, commit, git, release, run } = repository(t);
  const row = (time, until = '') =>
    `test,last_run,x,ignored_until\na,2026-12-28T${time}Z,1,\nb,0,0,${until}\n`;
  const until = '2027-01-10T00:00:00Z';
  commit('develop', { [RUNS]: row('09:00:00') });
  run('open');
  // A shared file changes on develop; after that the older release gets a newer result.
  commit('develop', { 'src/a.ts': '3' });
  const branch = checkout();
  commit(branch, { [RUNS]: row('13:00:00', until) });
  // Also when it comes from the branch of a release that is not merged.
  git('checkout', '-q', '-b', 'taken', 'develop');
  git('checkout', '-q', branch, '--', RUNS);
  commit('taken', {});
  assert.equal(run('results').code, 1);
  release();

  git('checkout', '-q', '-b', 'sync', 'develop');
  git('merge', '-q', '--no-edit', 'main');
  assert.equal(git('show', `HEAD:${RUNS}`), row('13:00:00', until).trim());
  assert.deepEqual(run('results'), {
    code: 1,
    text:
      'results of main or of a release, keep the rows of develop:\n' +
      `- ${RUNS}: a,2026-12-28T13:00:00Z,1`,
  });

  git('checkout', '-q', 'origin/develop', '--', ...LISTS);
  commit('sync', {});
  assert.equal(run('results').code, 0);
  // A row without a result is none, also when the release ignored it as well.
  commit('sync', { [RUNS]: row('09:00:00', until) });
  assert.equal(run('results').code, 0);
  // Neither is a result of its own.
  commit('sync', { [RUNS]: row('14:00:00', until) });
  assert.equal(run('results').code, 0);
});

test('a result of a release stays one after main was merged into develop', (t) => {
  const { checkout, commit, git, pulls, release, run } = repository(t);
  const row = (time) => `test,last_run,x,ignored_until\na,2026-12-28T${time}Z,1,\n`;
  /** Merges main into develop and keeps the lists of develop, as CONTRIBUTING.md says. */
  const sync = () => {
    git('checkout', '-q', 'develop');
    git('merge', '-q', '--no-ff', '--no-commit', 'main');
    git('checkout', '-q', 'HEAD', '--', ...LISTS);
    commit('develop', {});
  };
  const copied = (name) => {
    git('checkout', '-q', '-b', name, 'develop');
    git('checkout', '-q', 'main', '--', RUNS);
    commit(name, {});
    return run('results').code;
  };
  commit('develop', { [RUNS]: row('09:00:00') });
  commit('main', { 'src/fix.ts': '1' });
  sync();
  assert.equal(run('open').code, 0);
  // Nothing reaches develop while this release is open, and its branch is deleted.
  const branch = checkout();
  commit(branch, { [RUNS]: row('13:00:00') });
  assert.equal(run('check').code, 0, run('check').text);
  release();
  git('push', '-q', 'origin', '--delete', branch);
  git('update-ref', '-d', `refs/remotes/origin/${branch}`);
  assert.equal(copied('before'), 1);
  git('checkout', '-q', '-b', 'merged', 'develop');
  git('merge', '-q', '--no-ff', '--no-edit', 'main');
  assert.equal(run('results').code, 1);

  sync();
  assert.equal(copied('after'), 1);
  commit('develop', { 'src/a.ts': '3' });
  assert.equal(run('open').code, 0);
  assert.equal(pulls.length, 1);
  commit(checkout(), { [RUNS]: row('13:00:00') });
  assert.match(run('check').text, /\n- has results of another release or of newer code:\n/);

  // An older result of develop itself is none of a release.
  commit('develop', { [RUNS]: row('14:00:00') });
  git('checkout', '-q', '-b', 'back', 'develop');
  commit('back', { [RUNS]: row('09:00:00') });
  assert.equal(run('results').code, 0);
});

test('a release takes no result of another one along with main', (t) => {
  const { checkout, commit, git, pulls, release, run } = repository(t);
  const row = (time) => `test,last_run,x,ignored_until\na,2026-12-28T${time}Z,1,\n`;
  commit('develop', { [RUNS]: row('09:00:00') });
  run('open');
  const first = pulls.pop();
  commit('develop', { 'src/a.ts': '3' });
  run('open');
  const second = pulls.pop();
  // The older one is taken up again, measured and merged.
  pulls.push(first);
  commit(checkout(), { [RUNS]: row('13:00:00') });
  release();

  pulls.push(second);
  const branch = checkout();
  git('merge', '-q', '--no-edit', 'main');
  git('push', '-q', 'origin', branch);
  assert.match(
    run('check').text,
    /^no release of .*\n- has results of another release or of newer code:\n {2}- docs\/test-results\.csv: a,2026-12-28T13:00:00Z,1$/,
  );
  // Its own result is none of another one, also when it is on its branch at GitHub.
  commit(branch, { [RUNS]: row('14:00:00') });
  assert.equal(run('check').code, 0, run('check').text);
});

test('a release takes no result that develop got after its commit', (t) => {
  const { checkout, commit, git, run } = repository(t);
  const row = (time) => `test,last_run,x,ignored_until\na,2026-12-28T${time}Z,1,\n`;
  commit('develop', { [RUNS]: row('09:00:00') });
  run('open');
  commit('develop', { 'src/a.ts': '3', [RUNS]: row('13:00:00') });
  const branch = checkout();
  assert.equal(run('check').code, 0, run('check').text);
  commit(branch, { [RUNS]: row('13:00:00') });
  assert.match(
    run('check').text,
    /of newer code:\n {2}- docs\/test-results\.csv: a,.*T13:00:00Z,1$/,
  );
  commit(branch, { [RUNS]: row('14:00:00') });
  assert.equal(run('check').code, 0, run('check').text);
  // What the commit of the release has is its own.
  commit(branch, { [RUNS]: row('09:00:00') });
  assert.equal(run('check').code, 0, run('check').text);
  assert.equal(git('show', `origin/develop:${RUNS}`), row('13:00:00').trim());
});

test('a commit from within a merged branch is no release', (t) => {
  const { commit, git, run } = repository(t);
  git('checkout', '-q', '-b', 'feature', 'develop');
  const inner = commit('feature', { 'src/a.ts': '3' });
  commit('feature', { 'src/a.ts': '4' });
  git('checkout', '-q', 'develop');
  git('merge', '-q', '--no-ff', '--no-edit', 'feature');
  git('push', '-q', 'origin', 'develop');
  git('checkout', '-q', '-b', `release/${inner.slice(0, 12)}`, inner);
  assert.match(run('check').text, /^refused: .* is no commit of develop$/);
});

test('the results are judged in a branch that is older than the script', (t) => {
  const { commit, git } = repository(t);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'script-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  // As in ci.yaml: a copy from before the checkout of the head.
  fs.mkdirSync(path.join(folder, 'real'));
  fs.symlinkSync(path.join(folder, 'real'), path.join(folder, 'link'));
  const copy = path.join(folder, 'link', 'release.mjs');
  fs.copyFileSync(path.join(import.meta.dirname, 'release.mjs'), copy);
  git('checkout', '-q', '-b', 'old', 'develop');
  commit('old', { [RUNS]: 'test,last_run,x,ignored_until\na,2026-12-28T09:00:00Z,1,\n' });
  git('fetch', '-q', 'origin');
  const cwd = git('rev-parse', '--show-toplevel');
  const text = execFileSync('node', [copy, 'results', 'origin/develop'], { cwd, encoding: 'utf8' });
  assert.equal(text, 'no results of main or of a release\n');
});

test('a wrong command is refused', (t) => {
  const { run } = repository(t);
  assert.match(run('close').text, /^refused: usage/);
});
