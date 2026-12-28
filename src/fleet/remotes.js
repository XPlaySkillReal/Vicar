// Machines without Vicar's app and without agents of their own: the agent runs
// here, next to Vicar, under this machine's host and with this machine's
// sign-in, and its commands and file changes go to the other machine over SSH (src/remote/).
//
// Set up with `vicar remote add` on the server or in the web UI: each has a
// folder data/remote/<id> with its address, an SSH key of its own and the host
// key to expect. The key is not in the vault, since agents need it while they
// work, also after a restart of Vicar.

import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths, readJson, writeFileAtomic } from '../config.js';
import { shFolder, shQuote, shWrap } from '../shell.js';
import { newKeyPair } from './keypair.js';
import { logger } from '../log.js';
import { tr } from '../../web/js/i18n.js';

const log = logger('remotes');
const ENTER = fileURLToPath(new URL('../remote/enter.sh', import.meta.url));
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const HOST = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;
const USER = /^[a-z_][a-z0-9_.-]{0,31}$/i;
const CHECK_MS = 60000;

/** What `removeRemote` throws while agents still work there. */
export const STILL_OPEN = 'STILL_OPEN';

/** What an agent needs to work with files over there instead of here. Only agents listed here can. */
const AGENT_ARGS = {
  claude: [
    '--disallowedTools', 'Read,Edit,Write,NotebookEdit,Glob,Grep,LSP',
    '--allowedTools', 'mcp__remote__read',
    '--mcp-config', '/run/vicar/mcp.json',
    '--append-system-prompt-file', '/run/vicar/prompt.txt',
  ],
  // Its own sandbox would cut off the SSH connection and could not hold back
  // anything over there, so it is off: Codex decides itself when to ask.
  codex: [
    '-c', 'sandbox_mode="danger-full-access"',
    '-c', 'mcp_servers.remote.command="/run/vicar/code/files.js"',
  ],
};
export const REMOTE_KINDS = Object.keys(AGENT_ARGS);
// Claude's own check for "auto" turns down plain commands here, since its file
// tools are off; so you decide instead. Without those tools "edits" has no meaning.
const MODES = { claude: ['ask', 'full'], codex: ['ask', 'auto'] };

// --- the folders in data/remote ------------------------------------------------

const folder = (id) => path.join(paths.remoteDir, id);

export function listRemotes() {
  let names;
  try {
    names = fs.readdirSync(paths.remoteDir).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const id of names) {
    if (!ID.test(id)) continue;
    try {
      const def = readJson(path.join(folder(id), 'remote.json'), null);
      if (def) out.push({ id, label: String(def.label || id), kind: 'remote', host: def.host, username: def.username, port: def.port });
    } catch (err) {
      log.warn(err.message);
    }
  }
  return out;
}

/** The public key Vicar signs in with there, made on first use. */
export function remoteKey(id) {
  if (!ID.test(id)) throw new Error('A name may have a-z, 0-9 and - (up to 32 characters).');
  const file = path.join(folder(id), 'key');
  if (!fs.existsSync(file)) {
    const pair = newKeyPair(`vicar-remote-${id}`);
    writeFileAtomic(`${file}.pub`, `${pair.public.trim()}\n`);
    writeFileAtomic(file, pair.private);
  }
  return fs.readFileSync(`${file}.pub`, 'utf8').trim();
}

/** `hostKeys`: lines "ssh-ed25519 AAAA…" as in /etc/ssh/ssh_host_*_key.pub over there. */
export function addRemote({ id, label = id, host, username, port = 22, hostKeys }) {
  if (id === 'local') throw new Error('"local" is this computer. Pick another name.');
  remoteKey(id);
  if (!HOST.test(host ?? '')) throw new Error('Give the address of the machine.');
  // No default: signing in as root there should be a decision, not an oversight.
  if (!username) throw new Error('Give the user to sign in as there (--user).');
  if (!USER.test(username)) throw new Error('That is not a user name.');
  if (!(Number.isInteger(port) && port > 0 && port < 65536)) throw new Error('That is not a port.');
  const keys = String(hostKeys ?? '').split('\n').map((l) => l.trim().split(/\s+/)).filter(([type, key]) => /^(ssh-|ecdsa-)[a-z0-9-]+$/.test(type) && /^[A-Za-z0-9+/=]+$/.test(key ?? ''));
  if (!keys.length) throw new Error('The host keys of the machine are missing (its /etc/ssh/ssh_host_*_key.pub).');
  const dir = folder(id);
  writeFileAtomic(path.join(dir, 'known_hosts'), keys.map(([type, key]) => `vicar-remote ${type} ${key}\n`).join(''));
  writeFileAtomic(
    path.join(dir, 'ssh_config'),
    [
      'Host remote', `  HostName ${host}`, `  User ${username}`, `  Port ${port}`, '  HostKeyAlias vicar-remote', '  StrictHostKeyChecking yes', '  IdentitiesOnly yes',
      '  BatchMode yes', '  ConnectTimeout 10', '  ServerAliveInterval 15', '  ServerAliveCountMax 3', '  LogLevel ERROR', '',
    ].join('\n'),
  );
  // Last: from here on Vicar shows it.
  writeFileAtomic(path.join(dir, 'remote.json'), JSON.stringify({ label, host, username, port }, null, 2));
}

/**
 * Its agents would lose the way to that machine, so with `open` threads there
 * only with `force`; Vicar then shows them under "<name> (removed)".
 */
export function removeRemote(id, { force = false, open = 0 } = {}) {
  if (!ID.test(id) || !fs.existsSync(folder(id))) return false;
  if (open && !force) throw Object.assign(new Error(tr('Threads of {name} are still here: {n}. Delete them first.', { name: id, n: open })), { code: STILL_OPEN });
  fs.rmSync(folder(id), { recursive: true, force: true });
  return true;
}

/**
 * A folder as the other machine named it. It is typed into a shell of this
 * machine, where a control character would press a key: never trust it.
 */
export function plainFolder(dir) {
  if (!/^\/./.test(dir) || /[\x00-\x1f\x7f-\x9f\u2028\u2029\ufffd]/.test(dir) || path.posix.normalize(dir) !== dir || dir.endsWith('/')) {
    throw new Error(tr('An agent cannot be started in this folder: {dir}', { dir: JSON.stringify(dir).slice(0, 200) }));
  }
  return dir;
}

/** Run a sh script over there; `input` goes to its standard input. */
export function onRemote(id, script, { input, timeoutMs = 20000 } = {}) {
  const dir = folder(id);
  const args = ['-F', path.join(dir, 'ssh_config'), '-i', path.join(dir, 'key'), '-o', `UserKnownHostsFile="${path.join(dir, 'known_hosts')}"`, '-T', 'remote', shWrap(script)];
  return new Promise((resolve, reject) => {
    const child = execFile('ssh', args, { timeout: timeoutMs, maxBuffer: 8 << 20 }, (err, out, stderr) => {
      if (!err) return resolve(out);
      const text = err.killed ? 'The machine did not answer in time' : stderr.trim() || `exit ${err.code}`;
      reject(Object.assign(new Error(text), { exitCode: err.code }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// --- the machine as the rest of Vicar sees it ---------------------------------------

/** Looks like a Machine, but its agents are threads of `local`, this machine's host. */
export class RemoteMachine extends EventEmitter {
  constructor(def, { local, run = onRemote }) {
    super();
    Object.assign(this, { def, id: def.id, label: def.label, kind: 'remote', local, run });
    this.reachable = false;
    this.failure = null;
    this.timer = null;
    this.onLocal = () => this.emit('status');
  }

  get status() {
    if (!this.timer) return 'idle';
    if (this.local.status !== 'online') return this.local.status;
    return this.reachable ? 'online' : this.failure ? 'error' : 'connecting';
  }

  get error() {
    return this.local.status !== 'online' ? this.local.error : this.failure;
  }

  get threads() {
    return new Map([...this.local.all].filter(([, t]) => t.via?.id === this.id));
  }

  get home() {
    return null;
  }

  can(feature) {
    return this.local.can(feature);
  }

  /** Of this machine's agents, those that can work over there. */
  async agents(opts) {
    return (await this.local.agents(opts)).filter((a) => AGENT_ARGS[a.id]).map((a) => ({ ...a, modes: a.modes.filter((m) => MODES[a.id].includes(m)) }));
  }

  get limits() {
    return [];
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.check(), CHECK_MS);
    this.timer.unref?.();
    this.local.on('status', this.onLocal);
    this.check();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.local.off('status', this.onLocal);
  }

  kick() {
    this.reachable = false;
    this.failure = null;
    this.emit('status');
    this.check();
  }

  async check() {
    const before = this.status;
    try {
      await this.run(this.id, ':');
      this.reachable = true;
      this.failure = null;
    } catch (err) {
      this.reachable = false;
      this.failure = err.message;
    }
    if (this.status !== before) this.emit('status');
  }

  /** Run a script over there: attachments, git. */
  exec(script, opts) {
    return this.run(this.id, script, opts);
  }

  publicState() {
    return { id: this.id, label: this.label, kind: this.kind, status: this.status, error: this.error, errorCode: null, version: null, seenHostKey: null, address: `${this.def.username}@${this.def.host}${this.def.port === 22 ? '' : `:${this.def.port}`}` };
  }

  async call(method, params = {}, opts) {
    if (method === 'folders.list') return listFolders(this, params.dir);
    if (method === 'commands.list' && !params.thread) return this.local.call(method, { ...params, via: true }, opts);
    if (method !== 'thread.create') return this.local.call(method, params, opts);
    if (!AGENT_ARGS[params.agent]) throw new Error(tr('{agent} cannot work on {machine} from here. Possible: {agents}.', { agent: params.agent, machine: this.label, agents: REMOTE_KINDS.join(', ') }));
    const cwd = await this.resolveFolder(params.cwd);
    const mode = MODES[params.agent].includes(params.mode) ? params.mode : 'ask';
    return this.local.call(method, { ...params, mode, cwd, via: { id: this.id, command: [ENTER, folder(this.id), cwd], args: AGENT_ARGS[params.agent] } }, opts);
  }

  /** The full path of a folder over there, "~" and links resolved. */
  async resolveFolder(cwd) {
    let out;
    try {
      out = await this.run(this.id, `cd ${shFolder(cwd)} 2>/dev/null || exit 3; pwd -P`);
    } catch (err) {
      if (err.exitCode === 3) throw new Error(tr('The folder {dir} is not there.', { dir: cwd }));
      throw err;
    }
    return plainFolder(out.replace(/\n$/, ''));
  }
}

async function listFolders(machine, dir = '~') {
  const out = await machine.exec(`cd ${shFolder(dir)} || exit 3; pwd -P; for d in */; do [ -d "$d" ] || continue; r=0; [ -e "$d.git" ] && r=1; printf '%s\\t%s\\n' "$r" "\${d%/}"; done | head -500`);
  const [at, ...lines] = out.trimEnd().split('\n');
  return { dir: at, parent: path.posix.dirname(at), folders: lines.map((l) => ({ name: l.slice(2), repo: l[0] === '1' })) };
}

/**
 * A machine that was removed while threads of it are still there: they can be
 * read and deleted, but nothing runs over there any more.
 */
export class RemovedMachine extends RemoteMachine {
  constructor(def, { local }) {
    super(def, { local, run: () => Promise.reject(new Error(tr('This machine was removed from Vicar.'))) });
  }

  get status() {
    return this.timer ? this.local.status : 'idle';
  }

  get error() {
    return this.local.error ?? tr('Removed from Vicar, but threads of it are still here. Delete them.');
  }

  async check() {}

  publicState() {
    return { ...super.publicState(), address: '', removed: true };
  }
}

/** For `vicar remote test`: sign in there and say what is missing for agents. */
export async function testRemote(id) {
  const out = await onRemote(id, 'for c in bash setsid mktemp tail tar; do command -v $c >/dev/null 2>&1 || echo "$c"; done; tail --version 2>/dev/null | grep -q GNU || echo "GNU coreutils"');
  const missing = out.split('\n').filter(Boolean);
  if (missing.length) throw new Error(`Missing on that machine: ${missing.join(', ')}`);
}

/** Tries the whole way an agent's commands take, namespaces included. */
export function testShell(id, dir) {
  return new Promise((resolve, reject) => {
    const child = spawn(ENTER, [folder(id), dir], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 40000);
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (out += d));
    child.stdin.on('error', () => {});
    child.stdin.end('$SHELL -c \'echo "on=$(hostname)"\'\nexit\n');
    child.on('error', reject);
    child.on('close', () => {
      clearTimeout(timer);
      const m = /^on=(\S+)$/m.exec(out);
      if (m) resolve(m[1]);
      else reject(new Error(out.trim().slice(-600) || 'The shell did not start'));
    });
  });
}
