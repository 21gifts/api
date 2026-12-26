/**
 * The endpoints a change touches: those whose handler, or a function of src/
 * the handler calls itself, has other code. Further levels do not count.
 *
 * Both sides are compared as code, so a comment, the layout or a moved function
 * touches nothing. A call of a store method declared in an interface counts as
 * a call of its implementations, except the in-memory ones. A `central` file of
 * scripts/heavy-runs/runs.json touches no endpoint; the report names it.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { endpointName } from '../check-handbook.mjs';
import { filesBelow, isCode, readDefinition } from '../heavy-runs/definition.mjs';
import { FILE } from './update.mjs';

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

/** Whether one of the entries is the file or a folder that holds it. */
const isIn = (entries, file) =>
  entries.some((entry) => file === entry || file.startsWith(`${entry}/`));

/** A program of src/ alone: packages stay unresolved, so no node_modules is needed. */
function programOf(root) {
  const options = { noLib: true, types: [], target: ts.ScriptTarget.Latest };
  const host = ts.createCompilerHost(options, true);
  host.resolveModuleNames = (names, from) =>
    names.map((name) => {
      const isOwn = name.startsWith('@/');
      if (!isOwn && !name.startsWith('.')) return undefined;
      const base = isOwn
        ? path.join(root, 'src', name.slice(2))
        : path.resolve(path.dirname(from), name);
      const file = [`${base}.ts`, path.join(base, 'index.ts')].find((name) => fs.existsSync(name));
      return file && { resolvedFileName: file, extension: ts.Extension.Ts };
    });
  const files = filesBelow('src', root).filter(isCode);
  return ts.createProgram(
    files.map((file) => path.join(root, file)),
    options,
    host,
  );
}

/** The tokens of a node, without comments, layout and trailing commas. */
function codeOf(node) {
  const tokens = [];
  const visit = (part) => {
    if (ts.isJSDoc(part)) return;
    const children = part.getChildren();
    if (children.length) children.forEach(visit);
    else if (part.getText()) tokens.push(part.getText());
  };
  visit(node);
  return tokens
    .filter((token, index) => token !== ',' || !/^[)\]}]$/.test(tokens[index + 1] ?? ''))
    .join(' ');
}

/** The value of the first argument of a route: a path or a constant with one. */
function routeOf(node, source) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (!ts.isIdentifier(node)) return undefined;
  for (const statement of source.statements.filter(ts.isVariableStatement)) {
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (name.getText() === node.text && initializer && ts.isStringLiteralLike(initializer)) {
        return initializer.text;
      }
    }
  }
  return undefined;
}

/** Every method of a class that is not in memory, by `<interface>.<method>`. */
function implementationsOf(sources) {
  const methods = new Map();
  for (const statement of sources.flatMap((source) => [...source.statements])) {
    if (!ts.isClassDeclaration(statement) || /^InMemory/.test(statement.name?.text ?? '')) continue;
    const interfaces = (statement.heritageClauses ?? [])
      .flatMap((clause) => [...clause.types])
      .map((type) => type.expression.getText());
    for (const member of statement.members.filter(ts.isMethodDeclaration)) {
      for (const name of interfaces) {
        const key = `${name}.${member.name.getText()}`;
        methods.set(key, [...(methods.get(key) ?? []), member]);
      }
    }
  }
  return methods;
}

/**
 * Per endpoint the code of its handler and of the functions it calls itself.
 * @param {string} root
 * @param {string[]} central Files whose functions do not count.
 * @returns {Map<string, string>}
 */
export function codeByEndpoint(root, central) {
  const program = programOf(root);
  const checker = program.getTypeChecker();
  const nameOf = (source) => path.relative(root, source.fileName).split(path.sep).join('/');
  const sources = program.getSourceFiles().filter((source) => nameOf(source).startsWith('src/'));
  const implementations = implementationsOf(sources);

  const targetsOf = (declaration) => {
    const { parent } = declaration;
    const found = ts.isInterfaceDeclaration(parent)
      ? implementations.get(`${parent.name.text}.${declaration.name?.getText()}`)
      : undefined;
    return found ?? [declaration];
  };
  const calledBy = (nodes) => {
    const called = new Set();
    const visit = (node) => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const declaration = checker.getResolvedSignature(node)?.declaration;
        for (const target of declaration ? targetsOf(declaration) : []) {
          if (!isIn(central, nameOf(target.getSourceFile()))) called.add(target);
        }
      }
      ts.forEachChild(node, visit);
    };
    nodes.forEach(visit);
    return [...called];
  };
  /** A handler given by its name is that function. */
  const bodyOf = (node) => {
    if (!ts.isIdentifier(node)) return node;
    return checker.getSymbolAtLocation(node)?.valueDeclaration ?? node;
  };

  const byEndpoint = new Map();
  for (const source of sources.filter((entry) => /^src\/routes\/[^/]+$/.test(nameOf(entry)))) {
    const visit = (node) => {
      ts.forEachChild(node, visit);
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      const method = node.expression.name.text;
      const [first, ...rest] = node.arguments;
      if (!METHODS.has(method) || !rest.length) return;
      const route = routeOf(first, source);
      if (!route?.startsWith('/')) return;
      const handlers = rest.map(bodyOf);
      const name = endpointName(path.basename(source.fileName), method, route);
      const code = [...handlers.map(codeOf), ...calledBy(handlers).map(codeOf).sort()].join('\n');
      byEndpoint.set(name, `${byEndpoint.get(name) ?? ''}${code}`);
    };
    visit(source);
  }
  return byEndpoint;
}

/** The time in the row of an endpoint, also of a list with other columns. */
const timeIn = (text, endpoint) =>
  text
    .split('\n')
    .find((line) => line.startsWith(`${endpoint},`))
    ?.split(',')[2];

/**
 * What the working tree of `root` changed since it left `base`: the touched
 * endpoints, those of them whose row is no result of the change, the changed
 * shared files and the list as the base has it.
 * @param {string} root
 * @param {string} base
 * @returns {{ touched: string[], stale: string[], shared: string[], before: string }}
 */
export function changeSince(root, base) {
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  const { central } = readDefinition(root);
  const codes = new Map();
  const codeAt = (commit) => {
    if (codes.has(commit)) return codes.get(commit);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
    try {
      const archive = path.join(directory, 'src.tar');
      git('archive', '--output', archive, commit, 'src');
      execFileSync('tar', ['-xf', archive, '-C', directory]);
      codes.set(commit, codeByEndpoint(directory, central));
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
    return codes.get(commit);
  };
  const listAt = (commit) =>
    git('ls-tree', '--name-only', commit, '--', FILE).trim() === FILE
      ? git('show', `${commit}:${FILE}`)
      : '';

  const start = git('merge-base', base, 'HEAD').trim();
  const now = codeByEndpoint(root, central);
  const before = codeAt(start);
  const touched = [...now.keys()].filter((endpoint) => before.get(endpoint) !== now.get(endpoint));

  // The own commits that changed the list, the newest first.
  const lists = git('log', '--format=%H', `${start}..HEAD`, '--', FILE)
    .split('\n')
    .filter(Boolean)
    .map((commit) => ({ commit, text: listAt(commit) }));
  const listNow = fs.readFileSync(path.join(root, FILE), 'utf8');
  /** The commit that entered the row as it is now; none when it is not committed. */
  const enteredIn = (endpoint) => {
    const time = timeIn(listNow, endpoint);
    const other = lists.findIndex(({ text }) => timeIn(text, endpoint) !== time);
    return lists.slice(0, other < 0 ? undefined : other).at(-1)?.commit;
  };
  /** The lists of the base since then: a row copied from one was measured without the change. */
  const listsOfBase = git('log', '--full-history', '--format=%H', `${start}..${base}`, '--', FILE)
    .split('\n')
    .filter(Boolean)
    .map(listAt);
  /** Whether the row is a copy from the base or the endpoint changed again after it was entered. */
  const isStale = (endpoint) => {
    const time = timeIn(listNow, endpoint);
    if (listsOfBase.some((text) => timeIn(text, endpoint) === time)) return true;
    const commit = enteredIn(endpoint);
    return commit !== undefined && codeAt(commit).get(endpoint) !== now.get(endpoint);
  };
  const changed = git('diff', '--name-only', '--no-renames', '-z', start).split('\0');
  return {
    touched,
    stale: touched.filter(isStale),
    shared: changed.filter((file) => isIn([...central, 'package.json', 'bun.lock'], file)),
    before: listAt(start),
  };
}
