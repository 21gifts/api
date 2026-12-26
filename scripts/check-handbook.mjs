#!/usr/bin/env node
/**
 * Fail if docs/handbook does not document every exported function/class and
 * every HTTP endpoint. Run from the repo root. No extra packages.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const HANDBOOK_DIR = path.join(ROOT, 'docs', 'handbook');

function walk(dir, pred, acc = []) {
  if (!fs.existsSync(dir)) {
    return acc;
  }
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (
        ent.name === 'node_modules' ||
        ent.name === '__tests__' ||
        ent.name === 'dist' ||
        ent.name === '.next' ||
        ent.name === 'coverage'
      ) {
        continue;
      }
      walk(p, pred, acc);
    } else if (pred(p)) {
      acc.push(p);
    }
  }
  return acc;
}

function handbookText() {
  const files = walk(HANDBOOK_DIR, (p) => p.endsWith('.md'));
  if (files.length === 0) {
    console.error('HANDBOOK MISSING: docs/handbook/ has no markdown files');
    process.exit(1);
  }
  return files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
}

/**
 * The exported functions and classes below a folder, each with its file.
 * @param {string} srcRoot
 * @returns {Map<string, string>}
 */
function functionFiles(srcRoot) {
  const names = new Map();
  const add = (name, file) => {
    if (!names.has(name)) {
      names.set(name, file);
    }
  };
  if (!fs.existsSync(srcRoot)) {
    return names;
  }
  const files = walk(
    srcRoot,
    (p) =>
      /\.(ts|tsx)$/.test(p) &&
      !p.includes(`${path.sep}__tests__${path.sep}`) &&
      !p.endsWith('.d.ts') &&
      !p.endsWith('.test.ts') &&
      !p.endsWith('.test.tsx'),
  );
  const reFn = /^export\s+(async\s+)?function\s+([A-Za-z0-9_]+)/gm;
  const reDefault = /^export\s+default\s+(async\s+)?function\s+([A-Za-z0-9_]+)/gm;
  const reConstFn =
    /^export\s+const\s+([A-Za-z0-9_]+)\s*=\s*(async\s*)?(\(|function|create[<(\s]|new\s)/gm;
  const reClass = /^export\s+class\s+([A-Za-z0-9_]+)/gm;
  for (const f of files) {
    const t = fs.readFileSync(f, 'utf8');
    let m;
    reFn.lastIndex = 0;
    while ((m = reFn.exec(t))) {
      add(m[2], f);
    }
    reDefault.lastIndex = 0;
    while ((m = reDefault.exec(t))) {
      add(m[2], f);
    }
    reConstFn.lastIndex = 0;
    while ((m = reConstFn.exec(t))) {
      add(m[1], f);
    }
    reClass.lastIndex = 0;
    while ((m = reClass.exec(t))) {
      add(m[1], f);
    }
  }
  return names;
}

function extractFunctions(srcRoot) {
  return new Set(functionFiles(srcRoot).keys());
}

/**
 * The exported functions and classes of `src/`, each with its file relative to the root.
 * @param {string} [root]
 * @returns {Map<string, string>}
 */
function exportedFunctions(root = ROOT) {
  return new Map(
    [...functionFiles(path.join(root, 'src'))].map(([name, file]) => [
      name,
      path.relative(root, file).split(path.sep).join('/'),
    ]),
  );
}

function extractScreens() {
  const screens = new Set();
  const appDir = path.join(ROOT, 'src', 'app');
  if (fs.existsSync(appDir)) {
    const pages = walk(
      appDir,
      (p) => p.endsWith(`${path.sep}page.tsx`) || p.endsWith(`${path.sep}page.ts`),
    );
    for (const p of pages) {
      const rel = path.relative(appDir, path.dirname(p)).replace(/\\/g, '/');
      const route = rel === '' || rel === '.' ? '/' : `/${rel}`;
      screens.add(route);
    }
  }
  for (const name of fs.existsSync(ROOT) ? fs.readdirSync(ROOT) : []) {
    if (!name.endsWith('.html')) {
      continue;
    }
    if (name === 'index.html') {
      screens.add('/');
    } else if (name === '404.html') {
      screens.add('/404');
    } else {
      screens.add(`/${name.replace(/\.html$/, '')}`);
    }
  }
  return screens;
}

/** Finds `.get('/path'` and `.get(PATH_CONSTANT,`, also with the path on the next line. */
const ROUTE_RE =
  /\.(get|post|delete|put|patch)\(\s*(?:(['"])(\/[-A-Za-z0-9_./:]*)\2|([A-Z][A-Z0-9_]*)\s*,)/g;

const MOUNT_BY_FILE = {
  'health.ts': '/healthz',
  'member-habits.ts': '/habits',
  'info.ts': '/info',
  'auth.ts': '/auth',
  'me.ts': '/me',
  'banner.ts': '/banners',
  'lightning-address.ts': '/lightning-address',
  'stats.ts': '/gifts/stats',
  'shop-activity.ts': '/shops/activity',
  'grant-continuation.ts': '/funding/goal',
  'brand.ts': '',
  'push.ts': '',
  'member-events.ts': '',
  'wallet-report.ts': '',
  'wallet-hearts.ts': '',
  'wallet-counterparties.ts': '',
  'repayment.ts': '',
  'debug.ts': '/debug/accounts',
  'debug-wallet.ts': '/debug/accounts',
  'debug-contacts.ts': '/debug/contacts',
  'debug-api-log.ts': '/debug/api-log',
  'debug-diagnostics.ts': '/debug/diagnostics',
  'debug-db.ts': '/debug/db',
  'debug-external.ts': '/debug/external-pubkeys',
  'debug-messages.ts': '/debug/messages',
  'debug-payments.ts': '/debug',
  'debug-push.ts': '/debug/push-ping',
  'debug-push-broadcast.ts': '/debug/push-broadcast',
  'debug-passkey-renew.ts': '/debug/passkey-renew',
  'debug-shop-keys.ts': '/debug/shop-keys',
  'debug-shop-notes.ts': '/debug/shop-notes',
  'debug-trust.ts': '/debug/trust-edges',
  'debug-catalog.ts': '/debug/dump',
  'debug-shop-proofs.ts': '/debug/shop-proofs',
  'debug-logins.ts': '/debug',
  'debug-auth.ts': '/debug/auth',
  'well-known.ts': '/.well-known',
  'lnurl-server.ts': '',
};

/**
 * The name of an endpoint: `GET /messages/:id`.
 * @param {string} file The name of its route file.
 * @param {string} method
 * @param {string} route The path as the route file registers it.
 * @returns {string}
 */
function endpointName(file, method, route) {
  const mount = Object.hasOwn(MOUNT_BY_FILE, file)
    ? MOUNT_BY_FILE[file]
    : `/${file.replace(/\.ts$/, '')}`;
  return `${method.toUpperCase()} ${`${mount}${route === '/' ? '' : route}` || '/'}`;
}

/**
 * Every HTTP endpoint of the code with its route file, relative to the root.
 * @param {string} [root]
 * @returns {Map<string, string>}
 */
function endpointFiles(root = ROOT) {
  const endpoints = new Map();
  const server = path.join(root, 'src', 'server.ts');
  const routeDir = path.join(root, 'src', 'routes');
  if (!fs.existsSync(server)) {
    return endpoints;
  }
  if (!fs.existsSync(routeDir)) {
    console.error('HANDBOOK: src/server.ts exists but src/routes/ is missing');
    process.exit(1);
  }
  for (const file of fs.readdirSync(routeDir).filter((n) => n.endsWith('.ts'))) {
    const t = fs.readFileSync(path.join(routeDir, file), 'utf8');
    let m;
    ROUTE_RE.lastIndex = 0;
    while ((m = ROUTE_RE.exec(t))) {
      const route = m[3] ?? new RegExp(`^const ${m[4]} = '(/[^']*)';`, 'm').exec(t)?.[1];
      if (route === undefined) {
        // A lookup by a constant (`map.get(KEY, …)`), no route.
        continue;
      }
      endpoints.set(endpointName(file, m[1], route), `src/routes/${file}`);
    }
  }
  if (endpoints.size === 0) {
    console.error('HANDBOOK: src/server.ts present but no HTTP endpoints discovered');
    process.exit(1);
  }
  return endpoints;
}

function extractEndpoints() {
  return new Set(endpointFiles().keys());
}

function headingRe(kind, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^## ${kind}: ${esc}\\s*$`, 'm');
}

function sectionBody(text, kind, name) {
  const marker = `## ${kind}: ${name}`;
  let from = 0;
  while (from <= text.length) {
    const idx = text.indexOf(marker, from);
    if (idx < 0) {
      return '';
    }
    const atLine = idx === 0 || text[idx - 1] === '\n';
    const after = text[idx + marker.length];
    if (atLine && (after === undefined || after === '\n' || after === '\r')) {
      const start = idx + marker.length;
      const rest = text.slice(start).replace(/^\r?\n/, '');
      const next = rest.search(/\n## /);
      return next < 0 ? rest : rest.slice(0, next);
    }
    from = idx + marker.length;
  }
  return '';
}

function sectionComplete(body) {
  const bullets = (body.match(/^- \*\*/gm) || []).length;
  return bullets >= 3 && body.trim().length >= 80;
}

export {
  endpointFiles,
  endpointName,
  exportedFunctions,
  extractEndpoints,
  extractFunctions,
  extractScreens,
  walk,
};

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const text = handbookText();
  const missing = [];

  const fns = extractFunctions(path.join(ROOT, 'src'));
  for (const n of [...fns].sort()) {
    if (!headingRe('Function', n).test(text)) {
      missing.push(`Function: ${n} (missing ## Function: ${n})`);
    } else if (!sectionComplete(sectionBody(text, 'Function', n))) {
      missing.push(`Function: ${n} (incomplete — need ≥3 "- **…**" bullets and ≥80 characters)`);
    }
  }

  const screens = extractScreens();
  for (const n of [...screens].sort()) {
    if (!headingRe('Screen', n).test(text)) {
      missing.push(`Screen: ${n} (missing ## Screen: ${n})`);
    } else if (!sectionComplete(sectionBody(text, 'Screen', n))) {
      missing.push(`Screen: ${n} (incomplete)`);
    }
  }

  const endpoints = extractEndpoints();
  for (const n of [...endpoints].sort()) {
    if (!headingRe('Endpoint', n).test(text)) {
      missing.push(`Endpoint: ${n} (missing ## Endpoint: ${n})`);
    } else if (!sectionComplete(sectionBody(text, 'Endpoint', n))) {
      missing.push(`Endpoint: ${n} (incomplete)`);
    }
  }

  if (missing.length) {
    console.error('HANDBOOK INCOMPLETE:');
    for (const line of missing) {
      console.error(`  - ${line}`);
    }
    process.exit(1);
  }

  console.log(
    `Handbook complete: ${fns.size} functions, ${screens.size} screens, ${endpoints.size} endpoints.`,
  );
}
