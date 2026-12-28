#!/usr/bin/env node
/**
 * Tests of docs/test-results.csv, docs/response-times.csv and their scripts.
 * They start no heavy test and measure nothing. No extra packages.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { endpointFiles } from '../check-handbook.mjs';
import * as runCheck from '../heavy-runs/check.mjs';
import { ROOT, codeOf, contentOf, readRuns, unitsOf } from '../heavy-runs/definition.mjs';
import { enter, main as enterMain, ignore, reportsOf, sync } from '../heavy-runs/enter.mjs';
import { HEADER, NEVER, parseList } from '../heavy-runs/list.mjs';
import { commandsOf } from '../heavy-runs/run.mjs';
import * as timeCheck from '../response-times/check.mjs';
import { askedOf, resultOf } from '../response-times/measure.mjs';
import { codeByEndpoint } from '../response-times/touched.mjs';
import * as times from '../response-times/update.mjs';
import { ignoreOf, ignoresOf } from './ignored-until.mjs';

const NOW = Date.parse('2027-01-31T12:00:00Z');
const HOUR = 3_600_000;
const ago = (ms) => `${new Date(NOW - ms).toISOString().slice(0, 19)}Z`;
const agoMs = (ms) => new Date(NOW - ms).toISOString();

test('every heavy test belongs to one run and every source file to a topic or to central', () => {
  const { problems, definition } = readRuns();
  assert.deepEqual(problems, []);
  const text = fs.readFileSync(path.join(ROOT, 'docs/test-results.csv'), 'utf8');
  parseList(
    text,
    definition.runs.map((run) => run.name),
  );
});

test('the list of the response times has exactly the endpoints of the code', () => {
  const lines = [];
  assert.equal(times.main(['--check'], { log: (line) => lines.push(line) }), 0, lines.join('\n'));
  assert.deepEqual([...codeByEndpoint(ROOT, []).keys()].sort(), [...endpointFiles().keys()].sort());
});

test('a row is ignored until a time at most 30 days ahead', () => {
  const day = 24 * HOUR;
  const row = (until) => [{ name: 'a', until }];
  assert.deepEqual([...ignoresOf(row(ago(-30 * day)), NOW).ignored], [['a', ago(-30 * day)]]);
  assert.match(ignoresOf(row(ago(-31 * day)), NOW).wrong[0].problem, /more than 30 days/);
  assert.match(ignoresOf(row('2027-02-30T00:00:00Z'), NOW).wrong[0].problem, /is no time/);
  assert.equal(ignoresOf(row(ago(1000)), NOW).ignored.size, 0);
  assert.equal(ignoresOf(row(''), NOW).wrong.length, 0);
  assert.throws(() => ignoreOf(['--ignore', ago(1000), 'a'], NOW), /not in the future/);
  assert.throws(() => ignoreOf(['--ignore', ago(-day)], NOW), /usage/);
  assert.deepEqual(ignoreOf(['--unignore', 'a', 'b'], NOW), { names: ['a', 'b'], until: '' });
  assert.equal(ignoreOf(['x.log'], NOW), undefined);
});

const list = (...rows) => `${[HEADER, ...rows].join('\n')}\n`;
const report = (extra = {}) => ({
  test: 'a',
  last_run: ago(HOUR),
  duration_seconds: '9.0',
  cpu_cores: 1,
  result: 'pass',
  content: 'x',
  ...extra,
});

test('a result comes only from the report of a run of this content', () => {
  const names = ['a', 'b'];
  const options = { names, contentOfRun: () => 'x', now: NOW };
  const until = ago(-HOUR);
  const text = list(`a,${NEVER},${until}`, `b,${NEVER},`);
  const line = `2027-01-31 | heavy-run-report ${JSON.stringify(report())}`;
  assert.equal(
    enter(text, reportsOf(`noise\n${line}\n`), options),
    list(`a,${ago(HOUR)},9.0,1,pass,`, `b,${NEVER},`),
  );
  // A red result keeps the row ignored.
  const red = enter(text, [report({ result: 'fail' })], options);
  assert.equal(red, list(`a,${ago(HOUR)},9.0,1,fail,${until}`, `b,${NEVER},`));
  assert.throws(() => enter(red, [report()], options), /not older/);
  assert.throws(() => enter(text, [report({ content: 'y' })], options), /changed since/);
  assert.throws(() => enter(text, [report({ last_run: ago(-1000) })], options), /future/);
  assert.throws(() => enter(text, [report({ result: 'ok' })], options), /not the report/);
  assert.throws(() => enter(text, [report({ test: 'c' })], options), /not the report/);
  // For a release the whole code has to be that of the run.
  const release = { ...options, code: 'r' };
  assert.throws(() => enter(text, [report()], release), /other code than this release/);
  assert.throws(() => enter(text, [report({ code: 's' })], release), /other code/);
  assert.match(enter(text, [report({ code: 'r' })], release), /^a,.*,pass,$/m);
  assert.throws(() => ignore(text, { names: ['c'], until: '' }, names), /no such run/);
  assert.equal(sync(red, ['b', 'c', 'a']).split('\n')[2], `c,${NEVER},`);
  assert.throws(() => parseList(list(`a,${NEVER},`), names), /no row for b/);
  assert.throws(() => parseList(list(`b,${NEVER},`, `a,${NEVER},`), names), /order/);
});

test('the code of a release is all of it but the lists', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codeWith = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
    return codeOf(root);
  };
  let last = codeWith('src/a.ts', '1');
  for (const file of ['docs/test-results.csv', 'docs/response-times.csv', 'run.log', 'dist/a.js']) {
    assert.equal(codeWith(file, 'x'), last, file);
  }
  const other = [
    'src/a.ts',
    'e2e/a.ts',
    'integration/a.ts',
    'public/a.ico',
    'docs/a.md',
    'scripts/a.mjs',
  ];
  for (const file of [...other, 'bun.lock', 'playwright.config.ts', 'package.json']) {
    const code = codeWith(file, '2');
    assert.notEqual(code, last, file);
    last = code;
  }
});

test('a release takes a green row of up to 72 hours and nothing else', () => {
  const reasonOf = (values) =>
    runCheck.judgeAge([{ name: 'a', row: `a,${values}` }], NOW)[0]?.reason;
  assert.equal(reasonOf(`${ago(72 * HOUR)},9.0,1,pass`), undefined);
  assert.equal(reasonOf(`${ago(72 * HOUR + 1000)},9.0,1,pass`), 'older than 72 h');
  assert.equal(reasonOf(`${ago(-1000)},9.0,1,pass`), 'in the future');
  assert.equal(reasonOf(`${ago(0)},9.0,1,fail`), 'red');
  assert.equal(reasonOf(NEVER), 'never run');
});

test('a release takes a response time of up to 72 hours within 100 ms', () => {
  const reasonOf = (duration, measuredAt) => timeCheck.releaseReason({ duration, measuredAt }, NOW);
  assert.equal(reasonOf('100.0', agoMs(72 * HOUR)), undefined);
  assert.equal(reasonOf('100.1', agoMs(0)), 'over 100 ms');
  assert.equal(reasonOf('1.0', agoMs(72 * HOUR + 1)), 'older than 72 h');
  assert.equal(reasonOf('1.0', agoMs(-1)), 'in the future');
  assert.equal(reasonOf('', ''), 'not measured');
  const changed = (measuredAt, before) =>
    timeCheck.changeReason({ duration: '900.0', measuredAt }, before, NOW);
  assert.equal(changed(agoMs(1), { measuredAt: agoMs(2) }), undefined);
  assert.equal(changed(agoMs(1), { measuredAt: agoMs(1) }), 'not renewed');
  assert.equal(changed(agoMs(1), undefined), undefined);
});

test('only an answered request of an endpoint renews its row', () => {
  const record = (ms, status, endpoint, at = 1) =>
    `response-time ${agoMs(at)} ${ms}ms ${status} ${endpoint}`;
  const until = ago(-HOUR);
  const old = new Map([
    ['GET /a', { duration: '200.0', measuredAt: agoMs(HOUR), until }],
    ['GET /gone', { duration: '1.0', measuredAt: agoMs(HOUR), until: '' }],
  ]);
  const log = [
    record('100.04', 200, 'GET /a', 5),
    record('3', 200, 'GET /a', 2 * HOUR),
    record('3', 404, 'GET /a'),
    record('3', 200, 'GET /unknown'),
    record('3', 200, 'GET /a', -1000),
    `client text ${record('3', 200, 'GET /a')}`,
  ].join('\n');
  const { rows, skipped } = times.renew(old, ['POST /a', 'GET /a'], times.parseRecords(log), NOW);
  assert.deepEqual([...rows.keys()], ['GET /a', 'POST /a']);
  assert.deepEqual(rows.get('GET /a'), { duration: '100.1', measuredAt: agoMs(5), until });
  assert.deepEqual(skipped, { refused: 1, unknown: 1, time: 1 });
  const green = times.renew(rows, ['GET /a'], times.parseRecords(record('9', 200, 'GET /a')), NOW);
  assert.equal(green.rows.get('GET /a').until, '');
  assert.deepEqual(times.parseCsv(times.formatCsv(rows)), rows);
  assert.throws(() => times.parseCsv(`${times.HEADER}\nGET /a,1,0,\n`), /not a row/);
});

test('a measurement enters the asked endpoints and names each one without a value', () => {
  const all = ['GET /a', 'GET /b', 'GET /c'];
  const touched = (base) => (base === 'develop' ? ['GET /b'] : []);
  assert.deepEqual(askedOf([], all, touched), all);
  assert.deepEqual(askedOf(['--base', 'develop'], all, touched), ['GET /b']);
  assert.deepEqual(askedOf(['GET /a'], all, touched), ['GET /a']);
  assert.throws(() => askedOf(['GET /d'], all, touched), /no endpoint: GET \/d/);
  assert.throws(() => askedOf(['--base'], all, touched), /usage/);

  const good = `response-time ${agoMs(1)} 3.000ms 200 GET /a`;
  const other = `response-time ${agoMs(1)} 3.000ms 200 GET /other`;
  const refused = `response-time ${agoMs(1)} 3.000ms 403 GET /b`;
  const slower = `response-time ${agoMs(2)} 12.000ms 200 GET /a`;
  const slowerRefused = `response-time ${agoMs(3)} 20.000ms 400 GET /a`;
  const output = [slowerRefused, slower, good, other, refused, 'refused GET /b: {"error":"no"}'];
  const { records, missing } = resultOf(output.join('\n'), all);
  assert.deepEqual(records, [slower]);
  assert.equal(missing[0], 'refused GET /b: {"error":"no"}');
  assert.match(missing[1], /^not asked GET \/c/);
  assert.equal(missing.length, 2);
});

test('a run starts exactly its tests', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lists-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(commandsOf({ runner: 'bun' }, new Map([['x.test.ts', ['a[]', 'b']]]), dir), [
    ['bun', 'test', './x.test.ts', '-t', '^(a\\[\\]|b) '],
  ]);
  const kind = { runner: 'playwright', project: 'p' };
  assert.equal(commandsOf(kind, new Map([['e2e/x', null]]), dir)[0].at(-1), 'e2e/x');
  const [command] = commandsOf(kind, new Map([['e2e/x.spec.ts', ['a']]]), dir);
  assert.equal(command.at(-1), `--test-list=${path.join(dir, 'tests.txt')}`);
  assert.equal(fs.readFileSync(path.join(dir, 'tests.txt'), 'utf8'), 'x.spec.ts › a\n');
});

test('the parts of a test file are its top-level tests and groups', () => {
  const units = unitsOf(
    "const x = 1;\ntest('a', f);\ndescribe('b', () => { test('c', f); });",
    'x',
  );
  assert.deepEqual([...units.keys()], ['a', 'b']);
  assert.throws(() => unitsOf('test(name, f);', 'x'), /literal title/);

  // A test holds the helpers it uses, those of the helpers, and the hooks.
  const text = 'const a = 1;\nconst b = () => a;\nconst c = 2;\ntest.beforeEach(h);\n';
  const codeOf = (more) => unitsOf(`${text}test('x', () => b());${more}`, 'x').get('x');
  assert.match(codeOf(''), /beforeEach\(h\)[^]*const a = 1;[^]*const b =/);
  assert.doesNotMatch(codeOf(''), /const c/);
  assert.equal(codeOf(''), codeOf("\nconst d = 1;\ntest('y', () => d);"));
});

const runs = {
  heavy: '^e2e/.*\\.spec\\.ts$',
  byTitle: '^e2e/',
  central: ['src/server.ts'],
  kinds: { http: { text: 'nothing', runner: 'playwright', project: 'p' } },
  topics: { a: ['src/lib/a.ts', 'src/routes/a.ts'], b: ['src/lib/b.ts', 'src/routes/b.ts'] },
  runs: [
    { name: 'a', kind: 'http', topic: 'a' },
    { name: 'b', kind: 'http', topic: 'b' },
  ],
};
const functionOf = (name, value = 'x') => `export function ${name}(x) {\n  return ${value};\n}\n`;
const route = (name, body = '1') =>
  `import { ${name} } from '@/lib/${name}';\n` +
  `export function ${name}Routes() {\n  return new Hono().get('/', (c) => c.json(${name}(${body})));\n}\n`;
const specOf = (a, b) => `test('Function: a — x', ${a});\ntest('GET /b is ok', ${b});\n`;

/** A repository with the branch `develop` and, checked out, a branch from it. */
function repository(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lists-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
  const user = ['-c', 'user.name=test', '-c', 'user.email=test@example.com'];
  const git = (...args) => execFileSync('git', [...user, ...args], { cwd: root, env });
  const commit = (files, date = ago(100 * HOUR)) => {
    env.GIT_COMMITTER_DATE = date;
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'x');
  };
  const judgeWith =
    ({ main }) =>
    (...args) => {
      const lines = [];
      const code = main(['--root', root, ...args], { log: (l) => lines.push(l), now: NOW });
      return { code, text: lines.join('\n') };
    };
  git('init', '-q', '-b', 'develop');
  commit({
    'scripts/heavy-runs/runs.json': JSON.stringify(runs),
    'docs/test-results.csv': list(`a,${ago(90 * HOUR)},9.0,1,pass,`, `b,${NEVER},`),
    'docs/response-times.csv': `${times.HEADER}\nGET /a,1.0,${agoMs(9 * HOUR)},\nGET /b,0,0,\n`,
    'e2e/x.spec.ts': specOf(1, 1),
    'src/server.ts': '',
    'src/lib/a.ts': functionOf('a'),
    'src/lib/b.ts': functionOf('b'),
    'src/routes/a.ts': route('a'),
    'src/routes/b.ts': route('b'),
  });
  git('checkout', '-q', '-b', 'feature');
  return { commit, git, root, runs: judgeWith(runCheck), times: judgeWith(timeCheck) };
}

test('a change must renew exactly the runs it touches, after its last change', (t) => {
  const { commit, git, runs: check } = repository(t);
  const rows = (ms, result = 'pass', until = '') => ({
    'docs/test-results.csv': list(`a,${ago(ms)},9.0,1,${result},${until}`, `b,${NEVER},`),
  });
  commit({ 'src/server.ts': '//' });
  const shared = check('--base', 'develop');
  assert.equal(shared.code, 0);
  assert.match(shared.text, /^0 of 0 touched [^]*- src\/server\.ts$/);

  commit({ 'src/lib/a.ts': functionOf('a', 'x + 1') });
  assert.equal(check('--base', 'develop').code, 1);
  assert.equal(check('--base', 'develop', '--due').text, 'a');
  commit(rows(3000, 'fail'));
  assert.match(check('--base', 'develop').text, /- a: red/);
  commit(rows(2000));
  assert.equal(check('--base', 'develop').code, 0);

  // Only the changed test of a file counts.
  commit({ 'e2e/x.spec.ts': specOf(2, 1) });
  assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
  commit(rows(1000));
  assert.equal(check('--base', 'develop').code, 0);
  commit({ 'e2e/x.spec.ts': specOf(2, 2) });
  assert.equal(check('--base', 'develop', '--due').text, 'b');
  git('revert', '--no-edit', 'HEAD');
  // A helper of the file counts for the tests that use it.
  commit({ 'e2e/x.spec.ts': `const helper = 1;\n${specOf(2, 'helper')}` });
  assert.equal(check('--base', 'develop', '--due').text, 'b');
  git('revert', '--no-edit', 'HEAD');

  // An older green result does not replace a newer red one.
  commit(rows(500, 'fail'));
  commit(rows(1000));
  assert.equal(check('--base', 'develop').code, 1);

  const until = ago(-HOUR);
  commit(rows(500, 'fail', until));
  const ignored = check('--base', 'develop');
  assert.equal(ignored.code, 0);
  assert.match(ignored.text, /1 ignored[^]*- a: red at .*, until/);
});

test('a time copied from the base is no result of the change', (t) => {
  const { commit, git, times: check } = repository(t);
  const rows = (ms) => ({
    'docs/response-times.csv': `${times.HEADER}\nGET /a,1.0,${agoMs(ms)},\nGET /b,0,0,\n`,
  });
  git('checkout', '-q', 'develop');
  commit(rows(2000));
  git('checkout', '-q', 'feature');
  commit({ ...rows(2000), 'src/lib/a.ts': functionOf('a', 'x + 1') });
  assert.equal(check('--base', 'develop', '--due').text, 'GET /a');
  commit(rows(1000));
  assert.equal(check('--base', 'develop').code, 0);

  // Nor is one the base had before and does not have any more.
  git('checkout', '-q', 'develop');
  commit(rows(500));
  commit({ 'docs/response-times.csv': `${times.HEADER}\nGET /b,0,0,\n` });
  git('checkout', '-q', 'feature');
  git('merge', '-q', '--no-edit', '-s', 'ours', 'develop');
  commit(rows(500));
  assert.equal(check('--base', 'develop', '--due').text, 'GET /a');
  commit(rows(400));
  assert.equal(check('--base', 'develop').code, 0);
});

test('what a merge brings from the base is no change and no result of the branch', (t) => {
  const { commit, git, runs: check } = repository(t);
  commit({ 'src/lib/a.ts': functionOf('a', 'x + 1') });
  git('checkout', '-q', 'develop');
  const row = { 'docs/test-results.csv': list(`a,${ago(9000)},9.0,1,pass,`, `b,${NEVER},`) };
  commit({ ...row, 'src/lib/b.ts': functionOf('b', 'x + 1'), 'e2e/x.spec.ts': specOf(1, 3) });
  git('checkout', '-q', 'feature');
  git('merge', '-q', '--no-edit', 'develop');
  assert.equal(check('--base', 'develop', '--due').text, 'a');

  // The same when the base has taken its result back.
  git('checkout', '-q', 'develop');
  const taken = { 'docs/test-results.csv': list(`a,${NEVER},`, `b,${NEVER},`) };
  commit(taken);
  git('checkout', '-q', 'feature');
  git('merge', '-q', '--no-edit', '-s', 'ours', 'develop');
  assert.equal(check('--base', 'develop', '--due').text, 'a');

  // Nor is it one when a commit of the branch enters it again.
  commit(taken);
  commit(row);
  assert.equal(check('--base', 'develop', '--due').text, 'a');
});

test('on the branch of a release a result of other code is refused by itself', (t) => {
  const { commit, git, root } = repository(t);
  const log = path.join(root, 'run.log');
  const content = contentOf('a', readRuns(root), root);
  const enterWith = (code) => {
    fs.writeFileSync(log, `heavy-run-report ${JSON.stringify(report({ content, code }))}\n`);
    enterMain([log], { root, log: () => {}, now: NOW });
  };
  const before = codeOf(root);
  commit({ 'src/server.ts': '//' });
  git('checkout', '-q', '-b', 'release/x');
  assert.throws(() => enterWith(before), /other code than this release/);
  enterWith(codeOf(root));
  git('checkout', '-q', '-f', 'feature');
  enterWith(before);
});

test('the release judges every run and every endpoint', (t) => {
  const { commit, runs: check, times: checkTimes } = repository(t);
  assert.match(check().text, /- a: older than 72 h\n- b: never run/);
  assert.match(checkTimes().text, /^1 of 2 endpoints due[^]*- GET \/b: not measured/);
  commit({ 'src/routes/c.ts': route('c') });
  assert.match(checkTimes().text, /- GET \/c: without a row/);
  assert.equal(check().code, 2);
});

test('a release finds the runs due that ran before a shared file changed', (t) => {
  const { commit, git, runs: check } = repository(t);
  const rows = (a, b) => ({
    'docs/test-results.csv': list(`a,${ago(a)},9.0,1,pass,`, `b,${ago(b)},9.0,1,pass,`),
  });
  commit(rows(9 * HOUR, 9 * HOUR), ago(8 * HOUR));
  assert.equal(check().code, 0);
  // Neither a file of a topic nor a test nor a check is shared.
  commit({ 'scripts/heavy-runs/check.mjs': '//' }, ago(7 * HOUR));
  assert.equal(check().code, 0);
  commit({ 'src/lib/a.ts': functionOf('a', 'x + 1') }, ago(7 * HOUR));
  assert.equal(check('--due').text, 'a');
  commit({ 'e2e/x.spec.ts': specOf(1, 2) }, ago(7 * HOUR));
  assert.match(check().text, /- b: ran before e2e\/x\.spec\.ts changed \(/);
  // Also in the commit that enters a row: the change may be newer than the run.
  commit({ ...rows(7 * HOUR, 9 * HOUR), 'src/server.ts': '//' }, ago(6 * HOUR));
  assert.match(check().text, /^2 of 2 [^]*- a: ran before src\/server\.ts changed \(/);
  commit(rows(5 * HOUR, 5 * HOUR), ago(4 * HOUR));
  assert.equal(check().code, 0);

  // What a merge brings counts from the merge.
  git('checkout', '-q', '-b', 'other');
  commit({ 'package.json': '{}' }, ago(6 * HOUR));
  git('checkout', '-q', 'feature');
  commit({ 'README.md': 'x' }, ago(3 * HOUR));
  git('merge', '-q', '--no-edit', 'other');
  assert.equal(check('--due').text, 'a\nb');

  // The api serves the files of public/ as well.
  commit({ ...rows(2 * HOUR, 2 * HOUR) }, ago(2 * HOUR));
  assert.equal(check().code, 0);
  commit({ 'public/a.ico': 'x' }, ago(HOUR));
  assert.equal(check('--due').text, 'a\nb');

  // A release opened from develop itself is judged by its rows alone.
  assert.equal(check('--rows').code, 0);
  assert.equal(check('--rows', '--due').text, '');
});

test('a release finds a run due that never ran with two changes of its topic together', (t) => {
  const { commit, git, runs: check } = repository(t);
  const rows = (a) => ({
    'docs/test-results.csv': list(`a,${ago(a)},9.0,1,pass,`, `b,${ago(9 * HOUR)},9.0,1,pass,`),
  });
  const code = (value) => functionOf('a', value);
  commit(rows(9 * HOUR), ago(8 * HOUR));
  // The change and its result arrive in one commit: the pull request had to renew the row.
  commit({ ...rows(6 * HOUR), 'src/lib/a.ts': code('x + 1') }, ago(4 * HOUR));
  assert.equal(check().code, 0);
  // Another one was measured before that and arrives after it.
  commit({ ...rows(5 * HOUR), 'src/routes/a.ts': route('a', '2') }, ago(3 * HOUR));
  assert.match(check().text, /^1 of 2 [^]*- a: ran before src\/lib\/a\.ts changed \(/);
  commit(rows(2 * HOUR), ago(HOUR));
  assert.equal(check().code, 0);

  // A change that arrives without a result counts, also with a merge.
  git('checkout', '-q', '-b', 'other');
  commit({ 'src/lib/a.ts': code('x + 2') }, ago(5 * HOUR));
  git('checkout', '-q', 'feature');
  commit({ 'README.md': 'x' }, ago(HOUR));
  assert.equal(check().code, 0);
  git('merge', '-q', '--no-edit', 'other');
  assert.equal(check('--due').text, 'a');
});

test('a change touches an endpoint through its handler and what that calls itself', (t) => {
  const { commit, times: check } = repository(t);
  commit({ 'src/lib/b.ts': '// moved\n\nexport function b(x) { return x; }\n' });
  assert.equal(check('--base', 'develop').code, 0);
  commit({ 'src/lib/a.ts': functionOf('a', 'x + 1') });
  assert.equal(check('--base', 'develop', '--due').text, 'GET /a');
  commit({ 'src/routes/b.ts': route('b', '2') });
  assert.equal(check('--base', 'develop', '--due').text, 'GET /a\nGET /b');
  commit({
    'docs/response-times.csv': `${times.HEADER}\nGET /a,300.0,${agoMs(1)},\nGET /b,1.0,${agoMs(1)},\n`,
  });
  const renewed = check('--base', 'develop');
  assert.equal(renewed.code, 0);
  assert.match(renewed.text, /1 over 100 ms[^]*- GET \/a: 300\.0 ms/);
  commit({ 'src/lib/a.ts': functionOf('a', 'x + 2') });
  assert.match(
    check('--base', 'develop').text,
    /^1 of 2 [^]*- GET \/a: not renewed after the last change/,
  );
});
