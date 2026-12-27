// Small things every part of the host uses. The host is copied to other
// servers on its own, so nothing here imports from the rest of Vicar.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

export const HOST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION = JSON.parse(fs.readFileSync(path.join(HOST_DIR, 'package.json'), 'utf8')).version;

/** Where threads and the socket live: one host per user and machine. */
export const stateDir = () => process.env.VICAR_HOST_DIR || path.join(os.homedir(), '.local', 'state', 'vicar-host');
export const socketPath = () => process.env.VICAR_HOST_SOCKET || path.join(stateDir(), 'host.sock');

const LEVELS = ['debug', 'info', 'warn', 'error'];
export const log = Object.fromEntries(
  LEVELS.map((level, i) => [level, (...args) => i >= Math.max(0, LEVELS.indexOf(process.env.VICAR_LOG_LEVEL ?? 'info')) && console.error(new Date().toISOString(), level, ...args)]),
);

const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
export const newId = (prefix, n = 12) => prefix + [...randomBytes(n)].map((b) => ALPHABET[b % ALPHABET.length]).join('');

export function writeFileAtomic(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn(`${file}: ${err.message}`);
    return fallback;
  }
}

// Agents install themselves into the home folder; services start with a minimal PATH.
const BINS = ['.local/bin', 'bin', '.npm-global/bin', '.bun/bin', '.cargo/bin', '.opencode/bin', '.volta/bin', '.local/share/pnpm'];
export function agentEnv(extra = {}) {
  const home = os.homedir();
  const have = (process.env.PATH ?? '').split(':').filter(Boolean);
  const more = [...BINS.map((d) => path.join(home, d)), path.dirname(process.execPath), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'];
  const env = { ...process.env, PATH: [...new Set([...have, ...more])].join(':'), ...extra };
  // Of an agent this host itself was started from.
  for (const k of Object.keys(env)) if (/^(CLAUDECODE$|CLAUDE_CODE_(ENTRYPOINT|SESSION|SSE|EXECPATH|CHILD)|CODEX_(SANDBOX|THREAD))/.test(k)) delete env[k];
  return env;
}

export function which(bin, env = agentEnv()) {
  if (bin.includes('/')) return fs.existsSync(bin) ? bin : null;
  for (const dir of env.PATH.split(':')) {
    const file = path.join(dir, bin);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* next */
    }
  }
  return null;
}

/** Run a program; resolves { code, stdout, stderr } and never rejects (124: timeout, 127: missing). */
export function run(bin, args, { cwd, env = agentEnv(), input, timeoutMs = 20000, max = 8 << 20 } = {}) {
  return new Promise((resolve) => {
    const file = which(bin, env);
    if (!file) return resolve({ code: 127, stdout: '', stderr: `${bin} is not installed` });
    const child = spawn(file, args, { cwd, env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let [stdout, stderr, timedOut] = ['', '', false];
    const timer = setTimeout(() => ((timedOut = true), child.kill('SIGKILL')), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d) => stdout.length < max && (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr = (stderr + d).slice(-10000)));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
    const end = (code, err = '') => (clearTimeout(timer), resolve({ code, stdout, stderr: stderr + err }));
    child.on('error', (err) => end(127, err.message));
    child.on('close', (code) => end(timedOut ? 124 : (code ?? 1)));
  });
}

/** Calls `onLine` for every line of a stream; a line over `max` ends it. */
export function eachLine(stream, onLine, max = 64 << 20) {
  let buf = '';
  const decoder = new StringDecoder('utf8');
  stream.on('data', (chunk) => {
    buf += decoder.write(chunk);
    let from = 0;
    for (let nl; (nl = buf.indexOf('\n', from)) >= 0; from = nl + 1) {
      const line = buf.slice(from, nl).trim();
      if (line) onLine(line);
    }
    buf = buf.slice(from);
    if (buf.length > max) stream.destroy(new Error('A line is too long'));
  });
}

export const clip = (text, max) => {
  const t = String(text ?? '');
  return t.length > max ? `${t.slice(0, max)}\n… (${t.length - max} more characters)` : t;
};

export function expandHome(dir) {
  return dir === '~' || dir?.startsWith('~/') ? path.join(os.homedir(), dir.slice(1)) : dir;
}
