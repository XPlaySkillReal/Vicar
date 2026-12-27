// Ways to reach the Vicar host of a machine (host/), which only listens on a
// unix socket there.
//
//   local    - that socket on this machine
//   ssh      - Vicar's built-in SSH client (ssh2). Credentials come from the
//              encrypted vault or the ssh-agent; the socket is reached with
//              OpenSSH stream-local forwarding, so nothing is exposed over there.
//   openssh  - the system `ssh` binary with your ~/.ssh/config, agent,
//              ProxyJump etc. Vicar stores no credentials at all for these.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import ssh2 from 'ssh2';
import { sha256Fingerprint } from '../crypto.js';
import { ROOT_DIR, paths, ensureDir } from '../config.js';
import { shWrap } from '../shell.js';
import { logger } from '../log.js';
import { tr } from '../../web/js/i18n.js';

const log = logger('transport');
export const HOST_DIR = path.join(ROOT_DIR, 'host');
export const HOST_BIN = path.join(HOST_DIR, 'bin', 'vicar-host.js');
/** Where this machine's host listens (as host/src/util.js has it). */
const localSocket = () => process.env.VICAR_HOST_SOCKET || path.join(process.env.VICAR_HOST_DIR || path.join(os.homedir(), '.local', 'state', 'vicar-host'), 'host.sock');
const { Client } = ssh2;
const MAX_OUTPUT = 96 * 1024 * 1024; // of one command: a transcript window at most
const closedWhileConnecting = () => new Error('The connection was closed');

// Where the host's socket is over there, and whether it is there.
const DISCOVER_SCRIPT = [
  's="${VICAR_HOST_SOCKET:-${VICAR_HOST_DIR:-$HOME/.local/state/vicar-host}/host.sock}";',
  'up=false; [ -S "$s" ] && up=true;',
  `printf '{"socket":"%s","up":%s}\\n' "$s" "$up"`,
].join(' ');

/** No host answers on that machine: it has to be installed or started. */
export class NoHostError extends Error {
  constructor() {
    super(tr("Vicar's app is not running on this server."));
    this.code = 'NO_HOST';
  }
}

export function pickSocketPath(discovered) {
  for (const line of String(discovered).split('\n')) {
    if (!line.trim().startsWith('{')) continue; // a greeting of that server
    let found;
    try {
      found = JSON.parse(line);
    } catch {
      continue;
    }
    if (!found.up) throw new NoHostError();
    return found.socket;
  }
  throw new NoHostError();
}

/** Run a program with `input` on its standard input; resolves what it printed. */
export function runCapture(cmd, args, timeoutMs, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (out = (out + d).slice(0, MAX_OUTPUT)));
    child.stderr.on('data', (d) => (err = (err + d).slice(-10000)));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(Object.assign(new Error(err.trim().split('\n').slice(-3).join(' ') || `${cmd} exited with ${code}`), { exitCode: code }));
    });
    child.stdin?.on('error', () => {}); // it ended while we wrote
    child.stdin?.end(input);
  });
}

/** A long-running command to talk to: { stdin, stdout, stderr, kill(), onExit(fn) }. */
function talkTo(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {}); // it ended while we wrote
    child.once('error', reject);
    child.once('spawn', () =>
      resolve({
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        kill: () => child.kill(),
        onExit: (fn) => (child.exitCode !== null || child.signalCode !== null ? fn() : child.once('close', fn)),
      }),
    );
  });
}

// ---------------------------------------------------------------------------

export class LocalTransport extends EventEmitter {
  /** @param {{ socketPath?: string, start?: boolean }} def  `start`: bring the host up when none runs */
  constructor({ socketPath, start = true } = {}) {
    super();
    this.socketPath = socketPath || localSocket();
    this.start = start;
  }

  async connect() {
    if (await this.answers()) return;
    if (!this.start) throw new NoHostError();
    log.info('starting the Vicar host on this computer');
    await runCapture(process.execPath, [HOST_BIN, 'start'], 20000);
    if (!(await this.answers())) throw new NoHostError();
  }

  answers() {
    return this.open().then((s) => (s.destroy(), true), () => false);
  }

  open() {
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.socketPath);
      sock.once('connect', () => resolve(sock));
      sock.once('error', reject);
    });
  }

  exec(script, timeoutMs = 15000, input) {
    return runCapture('sh', ['-c', script], timeoutMs, input);
  }

  /** Run a sh script on this machine and talk to it. */
  spawn(script) {
    return talkTo('sh', ['-c', script]);
  }

  describe() {
    return { socketPath: this.socketPath };
  }

  close() {}
}

// ---------------------------------------------------------------------------

export class HostKeyError extends Error {
  constructor(fingerprint, expected) {
    super(
      expected
        ? `Host key changed! Expected ${expected}, got ${fingerprint}. Refusing to connect.`
        : `Unknown host key ${fingerprint}. Confirm it in Vicar to trust this machine.`,
    );
    this.code = expected ? 'HOSTKEY_MISMATCH' : 'HOSTKEY_UNTRUSTED';
    this.fingerprint = fingerprint;
  }
}

/**
 * Built-in SSH client. `def` comes from the vault:
 *   { host, port, username, auth: { type: 'agent'|'key'|'password'|'vicar-key',
 *     privateKey?, passphrase?, password? }, hostKey? }
 * `resolveKey(name)` returns a Vicar-generated key pair from the vault.
 */
export class SshTransport extends EventEmitter {
  constructor(def, { resolveKey } = {}) {
    super();
    this.def = def;
    this.resolveKey = resolveKey;
    this.client = null;
    this.seenHostKey = null;
  }

  connect() {
    const def = this.def;
    return new Promise((resolve, reject) => {
      const client = new Client();
      this.connecting = client;
      let hostKeyError = null;
      const opts = {
        host: def.host,
        port: Number(def.port) || 22,
        username: def.username,
        readyTimeout: 15000,
        keepaliveInterval: 15000,
        keepaliveCountMax: 3,
        hostVerifier: (key) => {
          const fp = sha256Fingerprint(key);
          this.seenHostKey = fp;
          if (def.hostKey && def.hostKey === fp) return true;
          hostKeyError = new HostKeyError(fp, def.hostKey || null);
          return false;
        },
      };
      const auth = def.auth ?? { type: 'agent' };
      if (auth.type === 'agent') {
        if (!process.env.SSH_AUTH_SOCK) return reject(new Error('No ssh-agent available to Vicar (SSH_AUTH_SOCK is not set)'));
        opts.agent = process.env.SSH_AUTH_SOCK;
      } else if (auth.type === 'key') {
        opts.privateKey = auth.privateKey;
        if (auth.passphrase) opts.passphrase = auth.passphrase;
      } else if (auth.type === 'vicar-key') {
        const pair = this.resolveKey?.(auth.keyName ?? 'default');
        if (!pair) return reject(new Error('Vicar SSH key not found in the vault'));
        opts.privateKey = pair.privateKey;
      } else if (auth.type === 'password') {
        opts.password = auth.password;
        opts.tryKeyboard = true;
        client.on('keyboard-interactive', (_name, _instr, _lang, prompts, finish) => {
          finish(prompts.map(() => auth.password));
        });
      }

      let settled = false;
      client.once('ready', () => {
        settled = true;
        if (this.closed) {
          client.end();
          return reject(closedWhileConnecting());
        }
        this.client = client;
        client.on('close', () => {
          if (this.client === client) this.client = null;
          this.emit('close');
        });
        resolve();
      });
      // Always listened to: ssh2 can report one failure twice ("read
      // ECONNRESET", then "Connection lost before handshake"), and an error
      // nobody listens to ends the whole process. After the connection is up,
      // 'close' follows and the machine reconnects.
      client.on('error', (err) => {
        if (settled) return;
        settled = true;
        if (hostKeyError) return reject(hostKeyError);
        const msg = err.level === 'client-authentication' ? 'SSH authentication failed (check user and credentials)' : err.message;
        reject(new Error(msg));
      });
      client.once('close', () => {
        if (settled) return;
        settled = true;
        reject(hostKeyError ?? closedWhileConnecting());
      });
      try {
        client.connect(opts);
      } catch (err) {
        reject(err);
      }
    });
  }

  /** Run a sh script there, with `input` on its standard input. */
  exec(script, timeoutMs = 15000, input) {
    return new Promise((resolve, reject) => {
      if (!this.client) return reject(new Error('SSH not connected'));
      this.client.exec(shWrap(script), (err, stream) => {
        if (err) return reject(err);
        let out = '';
        let errOut = '';
        const timer = setTimeout(() => {
          stream.close();
          reject(new Error('Remote command timed out'));
        }, timeoutMs);
        stream.setEncoding('utf8');
        stream.stderr.setEncoding('utf8');
        stream.on('data', (d) => {
          out += d;
          if (out.length <= MAX_OUTPUT) return;
          clearTimeout(timer);
          stream.close();
          reject(new Error('The remote command printed too much'));
          out = '';
        });
        stream.stderr.on('data', (d) => (errOut = (errOut + d).slice(-10000)));
        stream.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0 || code === undefined || code === null) resolve(out);
          else reject(Object.assign(new Error(errOut.trim() || `Remote command exited with ${code}`), { exitCode: code }));
        });
        if (input !== undefined) stream.end(input);
      });
    });
  }

  /** A stream to the host's socket. Throws NoHostError when none runs there. */
  async open() {
    this.socketPath = pickSocketPath(await this.exec(DISCOVER_SCRIPT));
    return new Promise((resolve, reject) => {
      if (!this.client) return reject(new Error('SSH not connected'));
      this.client.openssh_forwardOutStreamLocal(this.socketPath, (err, stream) => {
        if (err) return reject(new Error(`Cannot reach ${this.socketPath}: ${err.message}`));
        resolve(stream);
      });
    });
  }

  spawn(script) {
    return new Promise((resolve, reject) => {
      if (!this.client) return reject(new Error('SSH not connected'));
      this.client.exec(shWrap(script), (err, stream) => {
        if (err) return reject(err);
        let over = false;
        stream.on('close', () => (over = true));
        stream.on('error', () => {});
        resolve({
          stdin: stream,
          stdout: stream,
          stderr: stream.stderr,
          kill: () => stream.close(),
          onExit: (fn) => (over ? fn() : stream.once('close', fn)),
        });
      });
    });
  }

  describe() {
    return { socketPath: this.socketPath, hostKey: this.seenHostKey };
  }

  close() {
    this.closed = true;
    if (this.client) this.client.end();
    else this.connecting?.destroy(); // not up yet: 'close' ends connect()
    this.client = null;
  }
}

// ---------------------------------------------------------------------------

/**
 * Uses the system OpenSSH client: `ssh -N -L <local.sock>:<remote.sock> target`.
 * Requires non-interactive auth (agent or unencrypted key in ~/.ssh/config).
 */
export class OpenSshTransport extends EventEmitter {
  constructor(def, id) {
    super();
    this.def = def;
    this.id = id;
    this.child = null;
    ensureDir(paths.runDir);
    this.localSocket = path.join(paths.runDir, `tunnel-${id}.sock`);
  }

  baseArgs() {
    const args = ['-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];
    if (this.def.port) args.push('-p', String(this.def.port));
    return args;
  }

  async connect() {
    if (process.platform === 'win32') {
      throw new Error('System ssh tunnels need Linux or macOS. Use the built-in SSH connection instead.');
    }
    await this.exec(':'); // signed in?
  }

  exec(script, timeoutMs = 20000, input) {
    return runCapture('ssh', [...this.baseArgs(), this.def.target, shWrap(script)], timeoutMs, input);
  }

  async tunnel() {
    this.socketPath = pickSocketPath(await this.exec(DISCOVER_SCRIPT));
    if (this.closed) throw closedWhileConnecting();
    try {
      fs.unlinkSync(this.localSocket);
    } catch {
      /* ignore */
    }
    const args = [
      ...this.baseArgs(),
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'StreamLocalBindUnlink=yes',
      '-o', 'StreamLocalBindMask=0177',
      '-N', '-L', `${this.localSocket}:${this.socketPath}`,
      this.def.target,
    ];
    const child = spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.child = child;
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-10000)));
    const gone = () => {
      if (this.child !== child) return;
      this.child = null;
      this.emit('close');
    };
    child.on('close', gone);
    child.on('error', (err) => {
      stderr = err.code === 'ENOENT' ? 'There is no ssh command on this computer' : err.message;
      gone();
    });
    const started = Date.now();
    while (!fs.existsSync(this.localSocket)) {
      if (this.closed) {
        child.kill();
        throw closedWhileConnecting();
      }
      if (!this.child) throw new Error(stderr.trim() || 'ssh exited');
      if (Date.now() - started > 15000) {
        child.kill();
        throw new Error('Timed out waiting for the SSH tunnel');
      }
      await sleep(150);
    }
  }

  async open() {
    if (!this.child) await this.tunnel();
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.localSocket);
      sock.once('connect', () => resolve(sock));
      sock.once('error', reject);
    });
  }

  spawn(script) {
    return talkTo('ssh', [...this.baseArgs(), this.def.target, shWrap(script)]);
  }

  describe() {
    return { socketPath: this.socketPath };
  }

  close() {
    this.closed = true;
    this.child?.kill();
    this.child = null;
    try {
      fs.unlinkSync(this.localSocket);
    } catch {
      /* ignore */
    }
  }
}

/** The transport for a machine definition. `id` keeps the files of system ssh apart. */
export function createTransport(def, { id = def.id, resolveKey } = {}) {
  if (def.kind === 'local') return new LocalTransport(def);
  if (def.kind === 'ssh') return new SshTransport(def, { resolveKey });
  if (def.kind === 'openssh') return new OpenSshTransport(def, id);
  throw new Error(`Unknown machine kind ${def.kind}`);
}
