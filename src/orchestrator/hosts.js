// The machine the orchestrator agent runs on. The agent itself lives in a
// herdr pane there (see brain.js); a host only prepares its working folder
// (instructions plus the `vicar` command) and the way back to Vicar:
//
//   local:  `vicar` is a tiny Node script that calls Vicar on 127.0.0.1
//   remote: `vicar` is a POSIX sh + curl script that calls a 127.0.0.1 port on
//           that server, which SSH forwards back to Vicar over the connection
//           Vicar already keeps (a remote forward; nothing is exposed)
//
// Every call carries a random bearer token. It sits in a 0600 file in that
// folder, never on a command line.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT_DIR, ensureDir, writeFileAtomic } from '../config.js';
import { shQuote, shWrap } from '../shell.js';
import { REMOTE_KINDS } from '../herdr/remotes.js';
import { harnessBin } from './harnesses.js';
import { logger } from '../log.js';

const log = logger('hosts');
const IS_WINDOWS = process.platform === 'win32';

/** One argument for a .cmd file: cmd.exe reads it twice, then the program once. */
export function cmdQuote(arg) {
  const quoted = `"${String(arg).replace(/\r?\n/g, ' ').replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  const caret = (s) => s.replace(/[()[\]%!^"`<>&|;, *?]/g, '^$&');
  return caret(caret(quoted));
}

/** spawn, also for the .cmd files npm installs on Windows, which only cmd.exe runs. */
function start(file, args, opts) {
  if (!IS_WINDOWS || /\.exe$/i.test(file)) return spawn(file, args, opts);
  return spawn(`"${file}"`, args.map(cmdQuote), { ...opts, shell: true });
}
export const CLI_SCRIPT = path.join(ROOT_DIR, 'bin', 'vicar-cli.js');

// Agent CLIs install themselves into the user's home; services often start
// with a minimal PATH, so look there too.
const HOME_BINS = ['.local/bin', '.opencode/bin', '.npm-global/bin', '.bun/bin', '.volta/bin', '.cargo/bin', 'bin'];
const SYSTEM_BINS = ['/usr/local/bin', '/opt/homebrew/bin'];

/** Files every orchestrator folder gets, whatever the agent reads at start. */
function instructionFiles(instructions) {
  return {
    'AGENTS.md': instructions,
    // Claude Code and Antigravity read their own file names; both import AGENTS.md.
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
  };
}

const keptName = (name, content) => `.vicar/${name}-${createHash('sha256').update(content).digest('hex').slice(0, 12)}.json`;

// --- local ----------------------------------------------------------------------

export class LocalHost {
  constructor() {
    this.id = 'local';
  }

  env() {
    if (IS_WINDOWS) return process.env;
    const home = os.homedir();
    const have = new Set((process.env.PATH ?? '').split(':'));
    const extra = HOME_BINS.map((d) => path.join(home, d)).concat(SYSTEM_BINS).filter((d) => !have.has(d));
    return { ...process.env, PATH: [process.env.PATH, ...extra].filter(Boolean).join(':') };
  }

  /** Outside any project, so the agent picks up no project instructions. */
  async workDir() {
    return process.env.VICAR_BRAIN_DIR || path.join(os.homedir(), '.cache', 'vicar', 'brain');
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

  async findCommands(names) {
    return new Set(names.filter((n) => this.which(n)));
  }

  /** Run one program (no shell) and return what it printed; throws when it fails. */
  async runCommand(bin, args, { timeoutMs = 20000 } = {}) {
    const file = this.which(bin);
    if (!file) throw new Error(`There is no "${bin}" command on this computer.`);
    const r = await collect(start(file, args, { env: this.env(), stdio: ['ignore', 'pipe', 'pipe'] }), timeoutMs);
    return commandResult(bin, r);
  }

  /** Like runCommand, but takes text on stdin and returns { code, stdout, stderr } (124: timeout, 127: missing, 130: cancelled). */
  exec(bin, args, { input = '', timeoutMs = 20000, signal } = {}) {
    const file = this.which(bin);
    if (!file) return Promise.resolve({ code: 127, stdout: '', stderr: '' });
    const child = start(file, args, { cwd: os.homedir(), env: this.env(), stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {}); // it exited without reading
    child.stdin.end(input);
    return collect(child, timeoutMs, signal);
  }

  async loginStatus({ claude, codex }) {
    const run = (cmd, args) => collect(start(this.which(cmd) ?? cmd, args, { env: this.env(), stdio: ['ignore', 'pipe', 'pipe'] }), 15000);
    const [c, x] = await Promise.all([
      claude ? run('claude', ['auth', 'status', '--json']).then(parseClaudeStatus) : null,
      codex ? run('codex', ['login', 'status']).then((r) => r.code === 0) : null,
    ]);
    return { claude: c, codex: x };
  }

  /** Keep a small settings file for an agent Vicar starts; the same content is the same file. Returns its path. */
  async keepFile(name, content) {
    const file = path.join(await this.workDir(), keptName(name, content));
    ensureDir(path.dirname(file));
    writeFileAtomic(file, content);
    return file;
  }

  /**
   * Write the orchestrator's folder: instructions and the `vicar` command.
   * @returns {Promise<{dir: string, cli: string}>}
   */
  async install({ bridge, token, instructions, files = () => ({}) }) {
    const dir = await this.workDir();
    ensureDir(dir);
    const conf = await this.writeToken({ bridge, token });
    let cli;
    if (IS_WINDOWS) {
      cli = path.join(dir, 'vicar.cmd');
      fs.writeFileSync(cli, `@"${process.execPath}" "${CLI_SCRIPT}" "${conf}" %*\r\n`);
    } else {
      cli = path.join(dir, 'vicar');
      writeFileAtomic(cli, `#!/bin/sh\n# Vicar's command for the orchestrator agent (written by Vicar).\nexec ${shQuote(process.execPath)} ${shQuote(CLI_SCRIPT)} ${shQuote(conf)} "$@"\n`, 0o700);
    }
    for (const [name, content] of Object.entries({ ...instructionFiles(instructions(cli)), ...files(cli) })) {
      const file = path.join(dir, name);
      ensureDir(path.dirname(file));
      fs.writeFileSync(file, content);
    }
    return { dir, cli };
  }

  /** What the `vicar` command signs in with from now on. */
  async writeToken({ bridge, token }) {
    const conf = path.join(await this.workDir(), '.vicar-cli.json');
    writeFileAtomic(conf, JSON.stringify({ url: `http://127.0.0.1:${await bridge.httpPort()}/cli`, token }));
    return conf;
  }

  release() {}
}

/** This computer, for agents that run here and work elsewhere (herdr/remotes.js): only some can. */
export class SharedHost extends LocalHost {
  constructor() {
    super();
    this.id = 'shared';
  }

  async findCommands(names) {
    const able = new Set(REMOTE_KINDS.map(harnessBin));
    return super.findCommands(names.filter((n) => able.has(n)));
  }
}

const AUTH_FILE = '.vicar-auth';

// --- remote (over the machine's SSH connection) --------------------------------

export class RemoteHost {
  /** @param {import('../herdr/machine.js').Machine} machine */
  constructor(machine, bridge) {
    this.machine = machine;
    this.bridge = bridge;
    this.id = machine.id;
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
          : `The orchestrator can only run on this computer or on machines that use Vicar's built-in SSH connection.`,
      );
    }
    return client;
  }

  /** Run a shell script on the machine; resolves { code, stdout, stderr }. */
  runScript(script, { input, timeoutMs = 20000, signal } = {}) {
    let client;
    try {
      client = this.client;
    } catch (err) {
      return Promise.resolve({ code: 127, stdout: '', stderr: err.message });
    }
    const extra = HOME_BINS.map((d) => `$HOME/${d}`).concat(SYSTEM_BINS).join(':');
    const line = shWrap(`export PATH="${extra}:$PATH"; ${script}`);
    return new Promise((resolve) => {
      client.exec(line, (err, ch) => {
        if (err) return resolve({ code: 127, stdout: '', stderr: err.message });
        let stdout = '';
        let stderr = '';
        let exit = null;
        let done = false;
        const end = (code) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve({ code, stdout, stderr });
        };
        // Closing the channel alone leaves the program running there.
        const quit = () => {
          try {
            ch.signal('TERM');
          } catch {
            /* not every server takes signals */
          }
          ch.close();
        };
        const timer = setTimeout(() => {
          quit();
          end(124);
        }, timeoutMs);
        const onAbort = () => {
          quit();
          end(130);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) return onAbort();
        ch.setEncoding('utf8');
        ch.stderr.setEncoding('utf8');
        ch.on('data', (d) => (stdout += d));
        ch.stderr.on('data', (d) => (stderr += d));
        ch.on('exit', (code) => (exit = code));
        ch.on('close', () => end(exit ?? 0));
        ch.end(input ?? undefined);
      });
    });
  }

  async home() {
    if (!this.homeDir) {
      const r = await this.runScript('printf %s "$HOME"');
      if (r.code !== 0 || !r.stdout.startsWith('/')) throw new Error(`Cannot find the home directory on ${this.label}: ${r.stderr.trim() || r.code}`);
      this.homeDir = r.stdout;
    }
    return this.homeDir;
  }

  async workDir() {
    return `${await this.home()}/.cache/vicar/brain`;
  }

  async findCommands(names) {
    const r = await this.runScript(`for c in ${names.map(shQuote).join(' ')}; do command -v "$c" >/dev/null 2>&1 && echo "$c"; done`, { timeoutMs: 20000 });
    if (r.code === 124) throw new Error(`${this.label} did not answer in time`);
    return new Set(r.stdout.split('\n').map((l) => l.trim()).filter(Boolean));
  }

  async runCommand(bin, args, { timeoutMs = 20000 } = {}) {
    const r = await this.runScript([bin, ...args].map(shQuote).join(' '), { timeoutMs });
    return commandResult(bin, r, this.label);
  }

  async exec(bin, args, { input = '', timeoutMs = 20000, signal } = {}) {
    const script = `command -v ${shQuote(bin)} >/dev/null 2>&1 || exit 127; exec ${[bin, ...args].map(shQuote).join(' ')}`;
    return this.runScript(script, { input, timeoutMs, signal });
  }

  async loginStatus({ claude, codex }) {
    const script = [
      claude ? 'claude auth status --json 2>/dev/null | tr -d "\\n" | grep -q \'"loggedIn": *true\' && echo "claude yes" || echo "claude no"' : '',
      codex ? 'codex login status >/dev/null 2>&1 && echo "codex yes" || echo "codex no"' : '',
    ].filter(Boolean).join('\n');
    if (!script) return {};
    const r = await this.runScript(script, { timeoutMs: 30000 });
    const flag = (name) => {
      const l = r.stdout.split('\n').find((x) => x.startsWith(name + ' '));
      return l ? l.endsWith('yes') : null;
    };
    return { claude: flag('claude'), codex: flag('codex') };
  }

  async writeFile(file, content, mode = '600') {
    const r = await this.runScript(`umask 077 && mkdir -p "$(dirname ${shQuote(file)})" && cat > ${shQuote(`${file}.new`)} && chmod ${mode} ${shQuote(`${file}.new`)} && mv -f ${shQuote(`${file}.new`)} ${shQuote(file)}`, { input: content });
    if (r.code !== 0) throw new Error(`Cannot write to ${this.label}: ${r.stderr.trim() || r.code}`);
  }

  async keepFile(name, content) {
    const file = `${await this.workDir()}/${keptName(name, content)}`;
    await this.writeFile(file, content);
    return file;
  }

  async install({ token, instructions, files = () => ({}) }) {
    const dir = await this.workDir();
    const port = await this.ensureForward();
    const auth = `${dir}/${AUTH_FILE}`;
    const cli = `${dir}/vicar`;
    await Promise.all([
      this.writeToken({ token }),
      this.writeFile(cli, remoteCliScript(`http://127.0.0.1:${port}/cli`, auth), '700'),
      ...Object.entries({ ...instructionFiles(instructions(cli)), ...files(cli) }).map(([name, content]) => this.writeFile(`${dir}/${name}`, content)),
    ]);
    return { dir, cli };
  }

  async writeToken({ token }) {
    await this.writeFile(`${await this.workDir()}/${AUTH_FILE}`, `Authorization: Bearer ${token}\n`);
  }

  /** Whether the way back to Vicar went down with an earlier connection. */
  cutOff() {
    const client = this.machine.transport?.client;
    return Boolean(client) && this.forward?.client !== client;
  }

  /** Let the agent on that machine reach Vicar through an SSH remote forward. */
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
    log.info(`Vicar reachable from ${this.label} on 127.0.0.1:${port}`);
    return port;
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

/**
 * The `vicar` command on a server: POSIX sh + curl. Arguments go as form
 * fields, the token comes from a 0600 header file (curl -H @file), so neither
 * shows up in the process list.
 */
export function remoteCliScript(url, authFile) {
  return `#!/bin/sh
# Vicar's command for the orchestrator agent (written by Vicar).
# Calls Vicar through a port that SSH forwards back to it.
command -v curl >/dev/null 2>&1 || { echo "vicar: curl is needed on this machine" >&2; exit 2; }
use_stdin=
for a in "$@"; do case "$a" in -|--*=-) use_stdin=1 ;; esac; done
n=$#
for a in "$@"; do set -- "$@" --data-urlencode "arg=$a"; done
shift "$n"
[ -n "$use_stdin" ] && set -- "$@" --data-urlencode "stdin@-"
# Its token must not go through a proxy, nor to where a ~/.curlrc points.
out=$(curl -q -sS --noproxy '*' -m 900 -H @${shQuote(authFile)} --data-urlencode "v=1" "$@" -w '
%{http_code}' ${shQuote(url)}) || { echo "vicar: cannot reach Vicar. Is it running?" >&2; exit 2; }
code=\${out##*"
"}
body=\${out%"
"*}
[ -n "$body" ] && printf '%s\\n' "$body"
[ "$code" = 200 ] && exit 0
exit 1
`;
}

// --- helpers -----------------------------------------------------------------------

function collect(child, timeoutMs, signal) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const end = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill();
      end(124);
    }, timeoutMs);
    const onAbort = () => {
      child.kill();
      end(130);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      stderr += err.message;
      end(127);
    });
    child.on('close', (code) => end(code ?? 0));
  });
}

function commandResult(bin, r, where = 'this computer') {
  if (r.code === 0) return r.stdout;
  if (r.code === 124) throw new Error(`"${bin}" did not answer in time on ${where}.`);
  if (r.code === 127 && !r.stdout) throw new Error(r.stderr.trim() || `There is no "${bin}" command on ${where}.`);
  const why = (r.stderr || r.stdout).trim().split('\n').pop();
  throw new Error(`"${bin}" failed on ${where}${why ? `: ${why.slice(0, 200)}` : ''}.`);
}

function parseClaudeStatus(r) {
  try {
    return JSON.parse(r.stdout).loggedIn === true;
  } catch {
    return r.code === 0 ? null : false;
  }
}
