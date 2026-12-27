// Machines without herdr and without agents of their own: the agent runs here,
// next to Vicar, in this machine's herdr and with this machine's sign-in, and
// its commands and file changes go to the other machine over SSH (src/remote/).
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
import { setTimeout as sleep } from 'node:timers/promises';
import { paths, readJson, readKept, writeFileAtomic } from '../config.js';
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
const READY = 'vicar-remote-ready';
const NEW_PANE_MS = 60000; // a pane this young may not be in the snapshot yet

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
    '--sandbox', 'danger-full-access', '--ask-for-approval', 'on-request',
    '-c', 'mcp_servers.remote.command="/run/vicar/code/files.js"',
  ],
};
export const REMOTE_KINDS = Object.keys(AGENT_ARGS);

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
 * Its agents would lose the way to that machine, so with panes still open
 * there (as Vicar last saw them) only with `force`; Vicar then shows them
 * under "<name> (removed)" until they are closed.
 */
export function removeRemote(id, { force = false, open = openPanes(id) } = {}) {
  if (!ID.test(id) || !fs.existsSync(folder(id))) return false;
  if (open && !force) throw Object.assign(new Error(tr('Sessions are still open on {name}: {n}. Close them first.', { name: id, n: open })), { code: STILL_OPEN });
  fs.rmSync(folder(id), { recursive: true, force: true });
  return true;
}

function openPanes(id) {
  try {
    return Object.values(readJson(paths.remotePanes, {})).filter((x) => x === id).length;
  } catch {
    return 0;
  }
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

// --- which panes belong to which machine -----------------------------------------

/** herdr's terminal ids are random and never used twice, unlike pane ids. */
export class RemotePanes {
  constructor(file = paths.remotePanes) {
    this.file = file;
    this.map = new Map();
    this.young = new Map(); // terminal id -> when it was opened
    try {
      this.map = new Map(Object.entries(readKept(file, {}, (v) => v && typeof v === 'object')));
    } catch (err) {
      log.warn(err.message);
    }
  }

  of(pane) {
    return this.map.get(pane?.terminal_id) ?? null;
  }

  add(terminalId, id) {
    this.map.set(terminalId, id);
    this.young.set(terminalId, Date.now());
    this.save();
  }

  /** Forget the panes that are gone from a fresh snapshot. */
  prune(panes) {
    const there = new Set(panes.map((p) => p.terminal_id));
    let gone = false;
    for (const t of this.map.keys()) {
      if (there.has(t) || Date.now() - (this.young.get(t) ?? 0) < NEW_PANE_MS) continue;
      this.map.delete(t);
      this.young.delete(t);
      gone = true;
    }
    if (gone) this.save();
  }

  save() {
    writeFileAtomic(this.file, JSON.stringify(Object.fromEntries(this.map)));
  }

  /** The part of a snapshot that is `id`'s (null: this machine's own). */
  part(snap, id) {
    if (!this.map.size && id === null) return snap;
    const byId = new Map(snap.panes.map((p) => [p.pane_id, this.of(p)]));
    const mine = (x) => (byId.get(x.pane_id) ?? this.of(x)) === id;
    const panes = snap.panes.filter(mine);
    // A workspace or tab shows where its panes are; an empty one is this machine's.
    const shown = (key) => {
      const all = new Set(snap.panes.map((p) => p[key]));
      const own = new Set(panes.map((p) => p[key]));
      return (x) => own.has(x[key]) || (id === null && !all.has(x[key]));
    };
    return { workspaces: snap.workspaces.filter(shown('workspace_id')), tabs: snap.tabs.filter(shown('tab_id')), panes, agents: snap.agents.filter(mine) };
  }
}

// --- the machine as the rest of Vicar sees it ---------------------------------------

/** Looks like a Machine, but its sessions are panes of `local`, this machine's herdr. */
export class RemoteMachine extends EventEmitter {
  constructor(def, { local, run = onRemote }) {
    super();
    Object.assign(this, { def, id: def.id, label: def.label, kind: 'remote', local, panes: local.panes, run });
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

  get errorCode() {
    return null;
  }

  get info() {
    return this.local.info;
  }

  get transport() {
    return this.local.transport;
  }

  get snapshot() {
    return this.panes.part(this.local.all, this.id);
  }

  /** Agent names are taken for all of this herdr, not only for this machine. */
  get agentNames() {
    return this.local.agentNames;
  }

  get dialogs() {
    return this.local.dialogs;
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

  refresh() {
    return this.local.refresh();
  }

  promptsFor(paneId) {
    return this.local.promptsFor(paneId);
  }

  clearDialog(paneId) {
    return this.local.clearDialog(paneId);
  }

  publicState() {
    return { id: this.id, label: this.label, kind: this.kind, status: this.status, error: this.error, errorCode: null, version: null, seenHostKey: null, address: `${this.def.username}@${this.def.host}${this.def.port === 22 ? '' : `:${this.def.port}`}` };
  }

  async call(method, params = {}, opts) {
    if (method === 'workspace.create' || method === 'tab.create' || method === 'pane.split') return this.openPane(method, params, opts);
    if (method === 'agent.start') {
      this.checkKind(params.kind);
      params = { ...params, args: [...AGENT_ARGS[params.kind], ...(params.args ?? [])] };
    }
    return this.local.call(method, params, opts);
  }

  /** Throws for an agent that cannot work over there from here. */
  checkKind(kind) {
    if (AGENT_ARGS[kind]) return;
    throw new Error(tr('{agent} cannot work on {machine} from here. Possible: {agents}.', { agent: kind, machine: this.label, agents: REMOTE_KINDS.join(', ') }));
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

  /**
   * A new pane whose shell works over there. It is only handed out once that
   * shell is up: an agent must never start in a plain shell of this machine.
   */
  async openPane(method, { cwd, ...params }, opts) {
    const dir = await this.resolveFolder(cwd);
    const res = await this.local.call(method, params, opts);
    const pane = res.root_pane ?? res.pane;
    try {
      if (!pane?.terminal_id) throw new Error('herdr did not say which terminal it opened');
      this.panes.add(pane.terminal_id, this.id);
      await this.enter(pane.pane_id, dir);
    } catch (err) {
      await this.local.call('pane.close', { pane_id: pane?.pane_id }).catch(() => {});
      throw err;
    }
    return res;
  }

  async enter(paneId, dir, timeoutMs = 30000) {
    plainFolder(dir);
    await sleep(500); // the shell is coming up
    const command = `exec ${[ENTER, folder(this.id), dir].map(shQuote).join(' ')}`;
    await this.local.call('pane.send_input', { pane_id: paneId, text: command, keys: ['enter'] });
    const until = Date.now() + timeoutMs;
    let screen = '';
    while (Date.now() < until) {
      await sleep(300);
      try {
        screen = (await this.local.call('pane.read', { pane_id: paneId, source: 'visible', format: 'text' })).read?.text ?? '';
      } catch {
        break; // the shell ended, and its pane with it
      }
      if (screen.split('\n').some((l) => l.trim() === READY)) return;
      const said = /^vicar: (.+)$/m.exec(screen);
      if (said) throw new Error(said[1]);
    }
    throw new Error(tr('Could not open a shell on {machine}: {error}', { machine: this.label, error: screen.trim().split('\n').at(-1) || tr('unknown error') }));
  }

  /** What to type into one of its panes to run a command over there. */
  typed(command) {
    return `/run/vicar/bin/bash -c ${shQuote(command)}`;
  }
}

/**
 * A machine that was removed while agents of it were still open: they can be
 * seen, read and closed, but nothing runs over there any more.
 */
export class RemovedMachine extends RemoteMachine {
  constructor(def, { local }) {
    super(def, { local, run: () => Promise.reject(new Error(tr('This machine was removed from Vicar.'))) });
  }

  get status() {
    return this.timer ? this.local.status : 'idle';
  }

  get error() {
    return this.local.error ?? tr('Removed from Vicar, but sessions are still open. Close them.');
  }

  async check() {}

  async openPane() {
    throw new Error(tr('This machine was removed from Vicar.'));
  }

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
