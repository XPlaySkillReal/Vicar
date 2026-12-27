#!/usr/bin/env node
// Vicar's app for a server: `vicar-host` keeps the coding agents and their
// threads on this machine. Vicar connects to its socket, here or over SSH.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probe, serve } from '../src/server.js';
import { stopHost } from '../src/stop.js';
import { VERSION, log, socketPath, stateDir } from '../src/util.js';

const SELF = fileURLToPath(import.meta.url);
const UNIT = 'vicar-host.service';
const HELP = `Vicar host ${VERSION}: runs the coding agents on this server for Vicar

  vicar-host run         Run in the foreground
  vicar-host start       Run in the background, unless it runs already
  vicar-host stop        Stop it; running turns go on after the next start.
                         With VICAR_HOST_DIR only the one of that folder
  vicar-host ready       Wait until its service runs in this version; an older one restarts
  vicar-host status      Whether it runs, as JSON
  vicar-host install     Start it now and at every boot (systemd)
  vicar-host uninstall   Undo that; the threads stay
  vicar-host version

Threads are kept in ${stateDir()} (VICAR_HOST_DIR).`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runHost() {
  const running = await probe();
  if (running) {
    console.error(`A Vicar host already runs here (process ${running.pid}).`);
    process.exit(3);
  }
  const { Host } = await import('../src/host.js');
  const { mcpServer } = await import('../src/mcp.js');
  fs.rmSync(socketPath(), { force: true }); // nobody answers on it
  const host = new Host({ mcp: (t) => ({ vicar: mcpServer(t) }) });
  const server = await serve(host);
  host.begin();
  log.info(`Vicar host ${VERSION} on ${socketPath()}, ${host.threads.size} threads`);
  const stop = () => {
    host.close();
    server.closeAll();
    setTimeout(() => process.exit(0), 300);
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, stop);
  // One agent that misbehaves must not take the others down.
  process.on('unhandledRejection', (err) => log.error(err?.stack ?? err));
  process.on('uncaughtException', (err) => log.error(err.stack));
}

async function startHost() {
  const running = await probe();
  if (running) return running;
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const out = fs.openSync(path.join(stateDir(), 'host.log'), 'a', 0o600);
  // In a place of its own: ending what started it must not end the agents.
  const scope = isRoot() && hasSystemd() ? ['systemd-run', '--quiet', '--scope', '--collect'] : [];
  const [cmd, ...args] = [...scope, process.execPath, SELF, 'run'];
  spawn(cmd, args, { detached: true, stdio: ['ignore', out, out], cwd: os.homedir() }).unref();
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    const up = await probe();
    if (up) return up;
  }
  throw new Error(`It did not start. See ${path.join(stateDir(), 'host.log')}`);
}

const isRoot = () => process.getuid?.() === 0;
const hasSystemd = () => fs.existsSync('/run/systemd/system');
const systemctl = (...args) => execFileSync('systemctl', [...(isRoot() ? [] : ['--user']), ...args], { stdio: 'inherit' });
const unitFile = () => (isRoot() ? `/etc/systemd/system/${UNIT}` : path.join(os.homedir(), '.config/systemd/user', UNIT));

async function install() {
  if (!hasSystemd()) {
    await stop(); // an older version may still run
    await startHost();
    console.log('Started. This server has no systemd: start "vicar-host start" at boot yourself.');
    return;
  }
  await stopAll();
  const keep = ['VICAR_HOST_DIR', 'VICAR_HOST_SOCKET'].filter((k) => process.env[k]).map((k) => `Environment="${k}=${process.env[k]}"\n`).join('');
  fs.mkdirSync(path.dirname(unitFile()), { recursive: true });
  fs.writeFileSync(
    unitFile(),
    `[Unit]
Description=Vicar host (coding agents and their threads)
After=network-online.target

[Service]
ExecStart="${process.execPath}" "${SELF}" run
WorkingDirectory=${os.homedir()}
Environment="HOME=${os.homedir()}"
${keep}Restart=always
RestartSec=3

[Install]
WantedBy=${isRoot() ? 'multi-user.target' : 'default.target'}
`,
  );
  if (!isRoot()) {
    try {
      execFileSync('loginctl', ['enable-linger'], { stdio: 'ignore' }); // also without a login
    } catch {
      console.log('It ends when you sign out: "loginctl enable-linger" needs an administrator here.');
    }
  }
  systemctl('daemon-reload');
  systemctl('enable', '--now', UNIT);
  for (let i = 0; i < 100; i++) {
    if (await probe()) return console.log('Vicar host is installed and running.');
    await sleep(100);
  }
  throw new Error(`The service did not come up. See: journalctl -u ${UNIT}`);
}

/** The service, when it is set up here. */
const service = () =>
  hasSystemd() && fs.existsSync(unitFile())
    ? {
        mainPid: () => Number(execFileSync('systemctl', [...(isRoot() ? [] : ['--user']), 'show', '-p', 'MainPID', '--value', UNIT], { encoding: 'utf8' })),
        stop: stopService,
      }
    : null;

function stopService() {
  try {
    systemctl('stop', UNIT);
  } catch {
    /* it was not running */
  }
}

/** The host of this state folder; the service only when that is its host. */
const stop = () => stopHost({ probe, service: service(), ownFolder: Boolean(process.env.VICAR_HOST_DIR || process.env.VICAR_HOST_SOCKET) });

/** Also the service of another folder: there is one per user, and it is about to be replaced or removed. */
async function stopAll() {
  service()?.stop();
  await stop();
}

/** Before Vicar starts next to a host that is a service of its own (deploy/vicar.service). */
async function ready() {
  const told = new Set();
  for (let i = 0; i < 80; i++) {
    const up = await probe();
    if (up?.version === VERSION) return;
    if (up && !told.has(up.pid)) {
      told.add(up.pid);
      process.kill(up.pid, 'SIGTERM'); // its service brings it back in the new version
    }
    await sleep(250);
  }
  console.error('The Vicar host does not run in this version. Is its service set up?');
  process.exit(1);
}

const commands = {
  ready,
  run: runHost,
  async start() {
    const h = await startHost();
    console.log(JSON.stringify({ running: true, version: h.version, pid: h.pid, socket: socketPath() }));
  },
  async stop() {
    console.log((await stop()) ? 'Stopped.' : 'It was not running.');
  },
  async status() {
    const h = await probe();
    console.log(JSON.stringify({ running: Boolean(h), installed: VERSION, version: h?.version ?? null, pid: h?.pid ?? null, socket: socketPath() }));
  },
  install,
  async uninstall() {
    await stopAll();
    if (hasSystemd() && fs.existsSync(unitFile())) {
      systemctl('disable', UNIT);
      fs.rmSync(unitFile());
      systemctl('daemon-reload');
    }
    console.log(`Removed. The threads are still in ${stateDir()}.`);
  },
  version: () => console.log(VERSION),
  help: () => console.log(HELP),
};

const command = commands[process.argv[2] ?? 'help'];
if (!command) {
  console.error(HELP);
  process.exit(2);
}
try {
  await command();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
