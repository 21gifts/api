/**
 * What a heavy test run needs, made for this one run and removed after it.
 *
 * `need` is the entry of `kinds` in runs.json:
 * - `lock`: a port of 127.0.0.1 this start holds, because the run uses ports
 *   that exist once on the machine; a second start waits for it.
 * - `postgres`: the image of a database server of its own, on a free port.
 * - `env`: the environment of the test; null removes a variable of the caller.
 *
 * `{dir}` is a temporary folder of the run, also its TMPDIR, and `{port}` the
 * port of its database.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const WAIT_MS = 1000;
const DATABASE_TRIES = 60;
const GRACE_MS = 30_000;

/**
 * Runs a command in a process group of its own. `stop` ends the whole group
 * and waits until nothing of it is left.
 * @param {string[]} command
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, isQuiet?: boolean, stop?: AbortSignal }} [options]
 * @returns {Promise<{ code: number, output: string }>}
 */
export function runCommand([program, ...args], { cwd, env, isQuiet, stop } = {}) {
  return new Promise((resolve, reject) => {
    stop?.throwIfAborted();
    const stdio = isQuiet ? 'pipe' : 'inherit';
    const child = spawn(program, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', stdio, stdio],
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding('utf8').on('data', (text) => (output += text));
    }
    const signal = (name) => {
      try {
        return process.kill(-child.pid, name);
      } catch {
        return false;
      }
    };
    let ending;
    const end = () => {
      ending = (async () => {
        signal('SIGTERM');
        for (const until = Date.now() + GRACE_MS; signal(0) && Date.now() < until;) {
          await sleep(50);
        }
        signal('SIGKILL');
      })();
    };
    stop?.addEventListener('abort', end);
    const settle = async (act, value) => {
      stop?.removeEventListener('abort', end);
      await ending;
      act(value);
    };
    child.on('error', (error) => settle(reject, error));
    child.on('close', (code) => settle(resolve, { code: code ?? 1, output }));
  });
}

/**
 * Runs docker and gives what it printed; throws when it failed.
 * @param {string[]} args
 * @param {{ stop?: AbortSignal }} [options]
 * @returns {Promise<string>}
 */
export async function docker(args, options) {
  const { code, output } = await runCommand(['docker', ...args], { ...options, isQuiet: true });
  if (code !== 0) throw new Error(`docker ${args[0]} failed: ${output || code}`);
  return output.trim();
}

/** Holds the port and returns what frees it; waits while another start holds it. */
async function hold(port, log, stop) {
  for (let isTold = false; ; await sleep(WAIT_MS, undefined, { signal: stop })) {
    const server = net.createServer();
    const error = await new Promise((resolve) => {
      server.once('error', resolve);
      server.listen({ host: '127.0.0.1', port, exclusive: true }, () => resolve(undefined));
    });
    if (!error) return () => new Promise((resolve) => server.close(resolve));
    if (error.code !== 'EADDRINUSE') throw error;
    if (!isTold) log(`waiting: another run holds what this one needs (port ${port})`);
    isTold = true;
  }
}

/**
 * Starts a database server and waits until it answers.
 * @param {string} image
 * @param {string} name The name of its container.
 * @param {string[]} reach The options of `docker run` that make it reachable.
 * @param {AbortSignal} [stop]
 * @returns {Promise<void>}
 */
export async function startDatabase(image, name, reach, stop) {
  const settings = ['USER', 'PASSWORD', 'DB'].flatMap((key) => ['-e', `POSTGRES_${key}=gifts`]);
  // Without the stop: docker could make the container after its removal.
  await docker(['run', '-d', '--name', name, ...settings, ...reach, image]);
  for (let left = DATABASE_TRIES; ; await sleep(WAIT_MS, undefined, { signal: stop })) {
    try {
      // Over TCP: the server that only sets the database up does not listen there.
      await docker(['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'gifts'], { stop });
      break;
    } catch (error) {
      if (!--left) throw error;
    }
  }
}

/**
 * Makes what `need` names. Every step puts its removal into `undo`, so the
 * caller can clean up after a failure halfway.
 * @param {any} need
 * @param {Array<() => unknown>} undo
 * @param {{ log: (line: string) => void, stop?: AbortSignal }} options
 * @returns {Promise<{ dir: string, env: NodeJS.ProcessEnv }>}
 */
export async function prepare(need, undo, { log, stop }) {
  const id = `heavy-run-${crypto.randomBytes(4).toString('hex')}`;
  if (need.lock) undo.push(await hold(need.lock, log, stop));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${id}-`));
  undo.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  let port = '';
  if (need.postgres) {
    undo.push(() => docker(['rm', '-f', '-v', id]));
    await startDatabase(need.postgres, id, ['-p', '127.0.0.1::5432'], stop);
    port = (await docker(['port', id, '5432/tcp'], { stop })).split(':').pop();
  }
  const env = { ...process.env, TMPDIR: dir };
  for (const [name, value] of Object.entries(need.env ?? {})) {
    if (value === null) delete env[name];
    else env[name] = value.replaceAll('{dir}', dir).replaceAll('{port}', port);
  }
  return { dir, env };
}

/**
 * Runs every removal, the last one first, also when one fails.
 * @param {Array<() => unknown>} undo
 * @param {(line: string) => void} [log]
 */
export async function cleanUp(undo, log = console.error) {
  while (undo.length) {
    try {
      await undo.pop()();
    } catch (error) {
      log(`not removed: ${error.message}`);
    }
  }
}
