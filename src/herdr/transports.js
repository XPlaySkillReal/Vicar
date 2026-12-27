// Ways to reach a herdr socket.
//
//   local    - a unix socket on this machine (default ~/.config/herdr/herdr.sock)
//   ssh      - Vicar's built-in SSH client (ssh2). Credentials come from the
//              encrypted vault or the ssh-agent; the remote herdr socket is
//              reached with OpenSSH stream-local forwarding, so nothing has to
//              be installed or exposed on the remote side besides herdr + sshd.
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
import { paths, ensureDir } from '../config.js';
import { shWrap } from '../shell.js';

const { Client } = ssh2;
const MAX_OUTPUT = 96 * 1024 * 1024; // of one command: a transcript window at most
const closedWhileConnecting = () => new Error('The connection was closed');

/** Start of a sh loop over the places herdr may be installed in, as $h. */
export const EACH_HERDR = 'for h in "$(command -v herdr 2>/dev/null)" "$HOME/.local/bin/herdr" /usr/local/bin/herdr /opt/homebrew/bin/herdr; do';

// Prints `herdr session list --json` if herdr is found, otherwise {"home": ...}
// so the default socket path can still be derived.
const DISCOVER_SCRIPT = [
  EACH_HERDR,
  '  if [ -n "$h" ] && [ -x "$h" ]; then "$h" session list --json 2>/dev/null && exit 0; fi;',
  'done;',
  'printf \'{"home":"%s"}\\n\' "$HOME"',
].join(' ');

export function pickSocketPath(discoverOutput, sessionName) {
  const want = sessionName || null;
  let parsed = null;
  for (const line of String(discoverOutput).split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      parsed = JSON.parse(t);
      break;
    } catch {
      /* keep looking */
    }
  }
  if (parsed?.sessions?.length) {
    const s = want
      ? parsed.sessions.find((x) => x.name === want)
      : parsed.sessions.find((x) => x.default) ?? parsed.sessions[0];
    if (!s) throw new Error(`herdr session "${want}" not found (available: ${parsed.sessions.map((x) => x.name).join(', ')})`);
    if (s.running === false) throw new Error(`herdr session "${s.name}" is not running on that machine`);
    return s.socket_path;
  }
  if (parsed?.home) {
    return want && want !== 'default'
      ? `${parsed.home}/.config/herdr/sessions/${want}/herdr.sock`
      : `${parsed.home}/.config/herdr/herdr.sock`;
  }
  throw new Error('Could not find herdr on that machine');
}

/** Local sessions of the herdr installed next to Vicar. */
export async function discoverLocalSessions() {
  const out = await runCapture('sh', ['-c', DISCOVER_SCRIPT], 8000).catch(() => '');
  try {
    const parsed = JSON.parse(out.trim().split('\n').find((l) => l.trim().startsWith('{')) ?? '{}');
    if (parsed.sessions) return parsed.sessions;
  } catch {
    /* ignore */
  }
  const fallback = path.join(os.homedir(), '.config', 'herdr', 'herdr.sock');
  return fs.existsSync(fallback) ? [{ name: 'default', default: true, running: true, socket_path: fallback }] : [];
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
    child.stdout.on('data', (d) => (out = (out + d).slice(0, 1 << 20)));
    child.stderr.on('data', (d) => (err = (err + d).slice(-10000)));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(err.trim().split('\n').slice(-3).join(' ') || `${cmd} exited with ${code}`));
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
  constructor({ socketPath, session }) {
    super();
    this.socketPath = socketPath || null;
    this.session = session || null;
  }

  async connect() {
    if (!this.socketPath || this.session) {
      const sessions = await discoverLocalSessions();
      const s = this.session ? sessions.find((x) => x.name === this.session) : sessions.find((x) => x.default) ?? sessions[0];
      if (!s && !this.socketPath) throw new Error('herdr is not running on this computer');
      if (s) this.socketPath = s.socket_path;
    }
    if (!fs.existsSync(this.socketPath)) throw new Error(`herdr socket not found: ${this.socketPath}`);
  }

  open() {
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.socketPath);
      sock.once('connect', () => resolve(sock));
      sock.once('error', reject);
    });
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
 *     privateKey?, passphrase?, password? }, hostKey?, session?, socketPath? }
 * `resolveKey(name)` returns a Vicar-generated key pair from the vault.
 */
export class SshTransport extends EventEmitter {
  constructor(def, { resolveKey } = {}) {
    super();
    this.def = def;
    this.resolveKey = resolveKey;
    this.client = null;
    this.socketPath = def.socketPath || null;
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
    }).then(async () => {
      if (!this.socketPath || def.session) {
        try {
          const out = await this.exec(shWrap(DISCOVER_SCRIPT));
          this.socketPath = pickSocketPath(out, def.session);
        } catch (err) {
          this.close(); // don't leave the SSH connection open
          throw err;
        }
      }
    });
  }

  /** Run a command there, with `input` on its standard input. */
  exec(command, timeoutMs = 15000, input) {
    return new Promise((resolve, reject) => {
      if (!this.client) return reject(new Error('SSH not connected'));
      this.client.exec(command, (err, stream) => {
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

  open() {
    return new Promise((resolve, reject) => {
      if (!this.client) return reject(new Error('SSH not connected'));
      this.client.openssh_forwardOutStreamLocal(this.socketPath, (err, stream) => {
        if (err) return reject(new Error(`Cannot reach herdr socket ${this.socketPath}: ${err.message}`));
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
    this.socketPath = def.socketPath || null;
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
    if (!this.socketPath || this.def.session) {
      const out = await runCapture('ssh', [...this.baseArgs(), this.def.target, shWrap(DISCOVER_SCRIPT)], 20000);
      this.socketPath = pickSocketPath(out, this.def.session);
    }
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
      if (this.child === child) this.child = null;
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

  open() {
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
