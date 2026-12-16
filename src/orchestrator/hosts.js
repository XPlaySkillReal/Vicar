// Where the orchestrator's agent CLI runs. Vicar needs no API keys: it uses
// a coding agent you already signed in to (Claude Code, Codex, OpenCode,
// Antigravity, Gemini CLI), either on the machine Vicar runs on or on one of
// your servers, over the SSH connection Vicar already keeps to it.
//
// A host can spawn processes and hand the agent Vicar's tools:
//   local:  bin/vicar-mcp.js over stdio, talking to a private unix socket
//   remote: MCP over HTTP on a port that SSH forwards from the server's
//           127.0.0.1 back to Vicar (token-protected, nothing is exposed)

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { BRIDGE_SCRIPT } from './bridge.js';
import { ensureDir, paths } from '../config.js';
import { logger } from '../log.js';

const log = logger('hosts');
const IS_WINDOWS = process.platform === 'win32';

// Agent CLIs install themselves into the user's home; services often start
// with a minimal PATH, so look there too.
const HOME_BINS = ['.local/bin', '.opencode/bin', '.npm-global/bin', '.bun/bin', '.volta/bin', '.cargo/bin', 'bin'];
const SYSTEM_BINS = ['/usr/local/bin', '/opt/homebrew/bin'];

export function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function remotePrelude() {
  const extra = HOME_BINS.map((d) => `$HOME/${d}`).concat(SYSTEM_BINS).join(':');
  return `export PATH="${extra}:$PATH"; mkdir -p "$HOME/.cache/vicar/brain" && cd "$HOME/.cache/vicar/brain" || exit 1; `;
}

// --- local ----------------------------------------------------------------------

export class LocalHost {
  constructor() {
    this.id = 'local';
    this.remote = false;
    this.label = os.hostname();
  }

  env() {
    if (IS_WINDOWS) return process.env;
    const home = os.homedir();
    const have = new Set((process.env.PATH ?? '').split(':'));
    const extra = HOME_BINS.map((d) => path.join(home, d)).concat(SYSTEM_BINS).filter((d) => !have.has(d));
    return { ...process.env, PATH: [process.env.PATH, ...extra].filter(Boolean).join(':') };
  }

  workDir() {
    ensureDir(paths.brainDir);
    return paths.brainDir;
  }

  /** Full path of a command, or null. Honors PATHEXT on Windows. */
  which(command) {
    if (command.includes('/') || command.includes('\\')) return fs.existsSync(command) ? command : null;
    const dirs = (this.env().PATH ?? '').split(IS_WINDOWS ? ';' : ':').filter(Boolean);
    const exts = IS_WINDOWS ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').map((e) => e.toLowerCase()) : [''];
    for (const d of dirs) {
      for (const e of exts) {
        const p = path.join(d, command + e);
        try {
          fs.accessSync(p, IS_WINDOWS ? fs.constants.F_OK : fs.constants.X_OK);
          if (fs.statSync(p).isFile()) return p;
        } catch {
          /* next */
        }
      }
    }
    return null;
  }

  spawn(command, args) {
    const opts = { cwd: this.workDir(), env: this.env(), stdio: ['pipe', 'pipe', 'pipe'] };
    if (IS_WINDOWS) {
      const resolved = this.which(command) ?? command;
      if (/\.(cmd|bat)$/i.test(resolved)) {
        const line = [resolved, ...args].map((a) => `"${String(a).replace(/"/g, '""')}"`).join(' ');
        return spawn(line, { ...opts, shell: true });
      }
      return spawn(resolved, args, opts);
    }
    return spawn(command, args, opts);
  }

  /** Run a command line through the shell (ACP agents are configured that way). */
  spawnShell(commandLine) {
    const opts = { cwd: this.workDir(), env: this.env(), stdio: ['pipe', 'pipe', 'pipe'] };
    if (IS_WINDOWS) return spawn(commandLine, { ...opts, shell: true });
    return spawn('/bin/sh', ['-c', `exec ${commandLine}`], opts);
  }

  run(command, args, { input, timeoutMs = 20000 } = {}) {
    return collect(this.spawn(command, args), { input, timeoutMs });
  }

  async toolServer(bridge, token) {
    return { type: 'stdio', command: process.execPath, args: [BRIDGE_SCRIPT], env: bridge.env(token) };
  }

  async writePrivateFile(name, content) {
    const file = path.join(this.workDir(), name);
    fs.writeFileSync(file, content, { mode: 0o600 });
    return file;
  }

  async removeFile(file) {
    fs.rmSync(file, { force: true });
  }

  release() {}
}

// --- remote (over the machine's SSH connection) --------------------------------

export class RemoteHost {
  /** @param {import('../herdr/machine.js').Machine} machine */
  constructor(machine, bridge) {
    this.machine = machine;
    this.bridge = bridge;
    this.id = machine.id;
    this.remote = true;
    this.forward = null; // { client, port, listener }
    this.homeDir = null;
  }

  get label() {
    return this.machine.label;
  }

  get client() {
    const client = this.machine.transport?.client;
    if (!client) {
      throw new Error(
        this.machine.def.kind === 'ssh'
          ? `${this.label} is not connected right now.`
          : `The orchestrator can only run on machines that use Vicar's built-in SSH connection.`,
      );
    }
    return client;
  }

  /** Start a remote command; returns a ChildProcess-like object right away. */
  spawnShell(commandLine) {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    let channel = null;
    let killed = false;
    const finish = (code, signal) => {
      if (child.exitCode !== null) return;
      child.exitCode = code ?? (signal ? 143 : 0);
      child.stdout.end();
      child.stderr.end();
      child.emit('exit', child.exitCode, signal ?? null);
      child.emit('close', child.exitCode, signal ?? null);
    };
    child.kill = () => {
      killed = true;
      if (!channel) return true;
      try {
        channel.signal?.('TERM');
      } catch {
        /* not supported */
      }
      channel.end(); // EOF on stdin makes the CLIs exit
      setTimeout(() => channel.close(), 1500).unref();
      return true;
    };
    let client;
    try {
      client = this.client;
    } catch (err) {
      queueMicrotask(() => {
        child.emit('error', err);
        finish(127);
      });
      return child;
    }
    client.exec(`sh -c ${shQuote(remotePrelude() + 'exec ' + commandLine)}`, (err, ch) => {
      if (err) {
        child.emit('error', err);
        return finish(127);
      }
      channel = ch;
      if (killed) return child.kill();
      child.stdin.pipe(ch);
      ch.pipe(child.stdout, { end: false });
      ch.stderr.pipe(child.stderr, { end: false });
      let exit = [null, null];
      ch.on('exit', (code, signal) => (exit = [code, signal]));
      ch.on('close', () => finish(exit[0], exit[1]));
    });
    return child;
  }

  spawn(command, args) {
    return this.spawnShell([command, ...args].map(shQuote).join(' '));
  }

  run(command, args, { input, timeoutMs = 20000 } = {}) {
    return collect(this.spawn(command, args), { input, timeoutMs });
  }

  runScript(script, { input, timeoutMs = 20000 } = {}) {
    return collect(this.spawnShell(`sh -c ${shQuote(script)}`), { input, timeoutMs });
  }

  async home() {
    if (!this.homeDir) {
      const r = await this.runScript('printf %s "$HOME"');
      if (r.code !== 0 || !r.stdout.startsWith('/')) throw new Error(`Cannot find the home directory on ${this.label}`);
      this.homeDir = r.stdout;
    }
    return this.homeDir;
  }

  async workDir() {
    return `${await this.home()}/.cache/vicar/brain`;
  }

  /** Let the remote agent reach Vicar's tools through an SSH remote forward. */
  async toolServer(bridge, token) {
    const port = await this.ensureForward();
    return { type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${token}` } };
  }

  async ensureForward() {
    const client = this.client;
    if (this.forward?.client === client) return this.forward.port;
    this.release();
    const localPort = await this.bridge.httpPort();
    const port = await new Promise((resolve, reject) =>
      client.forwardIn('127.0.0.1', 0, (err, p) => (err ? reject(new Error(`${this.label} refused port forwarding: ${err.message}`)) : resolve(p))),
    );
    const listener = (info, accept, reject) => {
      if (info.destPort !== port) return reject?.();
      const remote = accept();
      const local = net.connect(localPort, '127.0.0.1');
      remote.pipe(local).pipe(remote);
      const destroy = () => {
        remote.destroy?.();
        local.destroy();
      };
      remote.on('error', destroy);
      local.on('error', destroy);
    };
    client.on('tcp connection', listener);
    client.once('close', () => {
      if (this.forward?.client === client) this.forward = null;
    });
    this.forward = { client, port, listener };
    log.info(`tools forwarded to ${this.label} 127.0.0.1:${port}`);
    return port;
  }

  async writePrivateFile(name, content) {
    const r = await this.runScript(
      `umask 077 && mkdir -p "$HOME/.cache/vicar" && cat > "$HOME/.cache/vicar/${name}" && printf %s "$HOME/.cache/vicar/${name}"`,
      { input: content },
    );
    if (r.code !== 0) throw new Error(`Cannot write to ${this.label}: ${r.stderr.trim() || r.code}`);
    return r.stdout;
  }

  async removeFile(file) {
    await this.runScript(`rm -f ${shQuote(file)}`).catch(() => {});
  }

  release() {
    const f = this.forward;
    this.forward = null;
    if (!f) return;
    f.client.removeListener('tcp connection', f.listener);
    try {
      f.client.unforwardIn('127.0.0.1', f.port, () => {});
    } catch {
      /* connection gone */
    }
  }
}

// --- helpers -----------------------------------------------------------------------

function collect(child, { input, timeoutMs }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const end = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill();
      end(124);
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      stderr += err.message;
      end(127);
    });
    child.on('close', (code) => end(code ?? 0));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}
