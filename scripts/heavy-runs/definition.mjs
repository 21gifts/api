/**
 * Which heavy test belongs to which run, read from runs.json.
 *
 * runs.json is the one definition:
 * - `heavy`: the pattern of the test files no light check runs.
 * - `topics`: the code of each topic. A file belongs to the topics with the
 *   longest entry that holds it.
 * - `central`: the files of src/ that belong to no topic (configuration, wiring
 *   and shared helpers). A change of one touches no run by itself.
 * - `kinds`: how a run starts and what it needs (run.mjs, prepare.mjs).
 * - `runs`: name, kind and topic, and the tests of the run:
 *   - `files`: whole test files, or folders of them;
 *   - `groups`: per test file the titles of its top-level tests or groups;
 *   - `titles`: the `byTitle` tests that do not name their topic;
 *   - `isShared`: the run takes the `byTitle` tests of central files.
 * - `byTitle`: the pattern of the test files whose tests name what they test.
 *   `Function: <name> …` belongs to the topic of the file that exports the
 *   function, any other to that of the route file of the `<METHOD> <path>` it
 *   names. A topic without a run for these tests leaves them to `isShared`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { endpointFiles, exportedFunctions } from '../check-handbook.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFINITION = 'scripts/heavy-runs/runs.json';

/**
 * @param {string} [root]
 * @returns {any}
 */
export const readDefinition = (root = ROOT) =>
  JSON.parse(fs.readFileSync(path.join(root, DEFINITION), 'utf8'));

/**
 * Every file below a folder, relative to the root and sorted.
 * @param {string} folder
 * @param {string} [root]
 * @returns {string[]}
 */
export function filesBelow(folder, root = ROOT) {
  if (!fs.existsSync(path.join(root, folder))) return [];
  return fs
    .readdirSync(path.join(root, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'),
    )
    .sort();
}

const holds = (entry, file) => file === entry || file.startsWith(`${entry}/`);

/** The longest of the entries that hold the file. */
const longestOf = (entries, file) =>
  entries.filter((entry) => holds(entry, file)).sort((one, other) => other.length - one.length)[0];

/** Whether the file is code a topic or `central` has to name. */
export const isCode = (file) =>
  /^src\/.*\.ts$/.test(file) && !/(^|\/)__tests__\/|\.d\.ts$/.test(file);

/**
 * The topics of a code file; none for a central file.
 * @param {any} definition
 * @param {string} file
 * @returns {string[]}
 */
export function topicsOf({ topics }, file) {
  const longest = longestOf([...new Set(Object.values(topics).flat())], file);
  return Object.keys(topics).filter((topic) => topics[topic].includes(longest));
}

const WORD = /[A-Za-z_$][\w$]*/g;

/** An import changes a test only together with the test that uses it. */
const WITHOUT_CODE = new Set([
  ts.SyntaxKind.ImportDeclaration,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
]);

/** The names a top-level statement declares. */
function declaredBy(statement) {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap(({ name }) => name.getText().match(WORD));
  }
  const isNamed = ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement);
  return isNamed && statement.name ? [statement.name.text] : [];
}

/**
 * The top-level tests and groups of a test file: title and code, with the code
 * of the file it uses, further levels included, and with the hooks. Two of the
 * same title are one entry.
 * @param {string} text
 * @param {string} file
 * @returns {Map<string, string>}
 */
export function unitsOf(text, file) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const units = new Map();
  const declared = new Map();
  let hooks = '';
  for (const statement of source.statements) {
    const call = ts.isExpressionStatement(statement) ? statement.expression : undefined;
    const callee = call && ts.isCallExpression(call) ? call.expression.getText() : '';
    // test.describe.configure(...) and hooks name no test.
    if (
      !/^(test|describe|it)\b/.test(callee) ||
      /\.(configure|beforeEach|afterEach|beforeAll|afterAll|use)$/.test(callee)
    ) {
      const names = declaredBy(statement);
      for (const name of names) declared.set(name, statement.getText());
      if (!names.length && !WITHOUT_CODE.has(statement.kind)) hooks += `${statement.getText()}\n`;
      continue;
    }
    const [title] = call.arguments;
    if (!title || !ts.isStringLiteralLike(title)) {
      throw new Error(`${file}: a top-level test without a literal title: ${call.getText()}`);
    }
    units.set(title.text, `${units.get(title.text) ?? ''}${statement.getText()}\n`);
  }
  const namesIn = (code) => (code.match(WORD) ?? []).filter((name) => declared.has(name));
  for (const [title, own] of units) {
    const used = new Set(namesIn(own + hooks));
    // A name added on the way is visited as well.
    for (const name of used) for (const next of namesIn(declared.get(name))) used.add(next);
    const helpers = [...new Set([...used].sort().map((name) => declared.get(name)))];
    units.set(title, [own, hooks, ...helpers].join('\n'));
  }
  return units;
}

/**
 * The definition joined with the tests and the code of a tree.
 * @param {string} [root]
 * @returns {{ definition: any, runOfTest: (file: string, title: string) => string | undefined,
 *   runsOfFile: (file: string) => string[], isSplit: (file: string) => boolean,
 *   isHeavy: (file: string) => boolean, testsOf: Map<string, Map<string, string[] | null>>,
 *   problems: string[] }}
 */
export function readRuns(root = ROOT) {
  const definition = readDefinition(root);
  const { heavy, byTitle, runs, topics, central, kinds } = definition;
  const problems = [];
  const isHeavy = (file) => new RegExp(heavy).test(file);
  const isByTitle = (file) => new RegExp(byTitle).test(file);
  const isGrouped = (file) => runs.some((run) => run.groups?.[file]);
  const isSplit = (file) => isByTitle(file) || isGrouped(file);

  const code = filesBelow('src', root).filter(isCode);
  const functions = exportedFunctions(root);
  const endpoints = endpointFiles(root);
  const titled = new Map(runs.flatMap((run) => (run.titles ?? []).map((t) => [t, run.name])));
  const shared = runs.find((run) => run.isShared)?.name;
  // Of several topics the first one with a run for these tests has the test.
  const titleRuns = runs.filter((run) => !run.files && !run.groups);
  const runOfCode = (file) => {
    if (!file) return undefined;
    const names = topicsOf(definition, file);
    return titleRuns.find((run) => names.includes(run.topic))?.name ?? shared;
  };
  const wholeRun = (file) => {
    const entry = longestOf(
      runs.flatMap((run) => run.files ?? []),
      file,
    );
    return runs.find((run) => run.files?.includes(entry))?.name;
  };

  const runOfTest = (file, title) => {
    if (isGrouped(file)) return runs.find((run) => run.groups?.[file]?.includes(title))?.name;
    if (!isByTitle(file)) return wholeRun(file);
    if (titled.has(title)) return titled.get(title);
    const name = /^Function: ([A-Za-z0-9_]+)/.exec(title)?.[1];
    const [endpoint] = /\b(?:GET|POST|PUT|PATCH|DELETE) \/[^\s?]*/.exec(title) ?? [];
    return runOfCode(functions.get(name) ?? endpoints.get(endpoint));
  };

  /** Per run its test files, each with the titles it takes, or null for all. */
  const testsOf = new Map(runs.map((run) => [run.name, new Map()]));
  const seenTitles = new Set();
  const heavyFiles = [...filesBelow('integration', root), ...filesBelow('e2e', root)].filter(
    isHeavy,
  );
  if (!heavyFiles.length) problems.push('the definition names no heavy test');
  for (const file of heavyFiles) {
    if (!isSplit(file)) {
      const name = wholeRun(file);
      if (name) testsOf.get(name).set(file, null);
      else problems.push(`${file} belongs to no run`);
      continue;
    }
    for (const title of unitsOf(fs.readFileSync(path.join(root, file), 'utf8'), file).keys()) {
      seenTitles.add(title);
      const name = runOfTest(file, title);
      if (!name) {
        problems.push(`${file}: "${title}" belongs to no run`);
        continue;
      }
      const tests = testsOf.get(name);
      tests.set(file, [...(tests.get(file) ?? []), title]);
    }
  }

  const names = runs.map((run) => run.name);
  for (const run of runs) {
    if (!/^[^,"\r\n]+$/.test(run.name ?? '')) problems.push(`not a name for a row: ${run.name}`);
    if (!kinds[run.kind]) problems.push(`${run.name}: no kind ${run.kind}`);
    if (!run.isShared && !topics[run.topic]) problems.push(`${run.name}: no topic ${run.topic}`);
    if (!testsOf.get(run.name).size) problems.push(`${run.name} has no test`);
  }
  if (new Set(names).size !== names.length) problems.push('two runs have one name');
  const named = runs.flatMap((run) => [
    ...(run.titles ?? []),
    ...Object.values(run.groups ?? {}).flat(),
  ]);
  for (const title of named) {
    if (!seenTitles.has(title)) problems.push(`no test is named "${title}"`);
  }
  if (new Set(named).size !== named.length) problems.push('a title is in the definition twice');

  const entries = Object.values(topics).flat();
  for (const file of code) {
    const isTopic = Boolean(longestOf(entries, file));
    if (isTopic === Boolean(longestOf(central, file))) {
      problems.push(
        isTopic ? `${file} is in a topic and central` : `${file} is in no topic and not central`,
      );
    }
  }
  for (const entry of new Set([...entries, ...central])) {
    if (!fs.existsSync(path.join(root, entry))) problems.push(`${entry} does not exist`);
  }

  const runsOfFile = (file) => {
    const names = topicsOf(definition, file);
    return runs.filter((run) => names.includes(run.topic)).map((run) => run.name);
  };
  return { definition, runOfTest, runsOfFile, isSplit, isHeavy, testsOf, problems };
}

/** The two lists of results: entering one changes no code. */
const LIST = /^docs\/(test-results|response-times)\.csv$/;

/**
 * One value for everything a run is built from and tests, whatever its topic:
 * a result of a release belongs to exactly this code.
 * @param {string} [root]
 * @returns {string}
 */
export function codeOf(root = ROOT) {
  const settings = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(json|lock|[cm]?[jt]s)$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const folders = ['docs', 'e2e', 'integration', 'public', 'scripts', 'src'];
  const files = [...settings, ...folders.flatMap((folder) => filesBelow(folder, root))];
  const code = crypto.createHash('sha256');
  for (const file of files.filter((name) => !LIST.test(name))) {
    const text = fs.readFileSync(path.join(root, file));
    code.update(`${file}\0${crypto.createHash('sha256').update(text).digest('hex')}\0`);
  }
  return code.digest('hex');
}

/**
 * One value for the tests of a run and the code of its topic: a report belongs
 * to exactly that content.
 * @param {string} name
 * @param {ReturnType<typeof readRuns>} read
 * @param {string} [root]
 * @returns {string}
 */
export function contentOf(name, { definition, testsOf }, root = ROOT) {
  const hash = crypto.createHash('sha256');
  const add = (label, text) => hash.update(`${label}\0`).update(text).update('\0');
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  for (const [file, titles] of testsOf.get(name)) {
    if (!titles) add(file, read(file));
    else {
      const units = unitsOf(read(file), file);
      for (const title of titles) add(`${file}\0${title}`, units.get(title));
    }
  }
  const { topic } = definition.runs.find((run) => run.name === name);
  const files = (definition.topics[topic] ?? []).flatMap((entry) =>
    fs.statSync(path.join(root, entry)).isFile() ? [entry] : filesBelow(entry, root),
  );
  for (const file of [...new Set(files)].sort()) {
    if (!/(^|\/)__tests__\//.test(file) && topicsOf(definition, file).includes(topic)) {
      add(file, read(file));
    }
  }
  return hash.digest('hex');
}
