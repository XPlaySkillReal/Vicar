// A command of the project (its setup, a dev server, the tests) that runs for a
// thread without its agent. It gets a process group of its own, so stopping it
// also ends what it started.

import { spawn } from 'node:child_process';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { agentEnv } from './util.js';

const KILL_MS = 5000;
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
// Colors and the like, and a progress line that draws over itself.
const plain = (text) => text.replace(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, '').replace(/\r+\n/g, '\n').replace(/\r/g, '\n');

/**
 * Run `command` in the folder `dir`; `via` as in thread.json, for one that
 * works on another machine. Gives { done: Promise<{ code }>, stop() }.
 */
export function runCommand({ command, dir, via = null }, onText = () => {}) {
  const opts = { env: agentEnv(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] };
  const child = via
    ? spawn('bash', [...via.command, 'bash', '-c', `cd ${quote(dir)} || exit 1\n${command}`], { ...opts, cwd: os.homedir() })
    : spawn('sh', ['-c', command], { ...opts, cwd: dir });
  for (const s of [child.stdout, child.stderr]) {
    const decoder = new StringDecoder('utf8');
    s.on('data', (d) => onText(plain(decoder.write(d))));
  }
  let over = false;
  const signal = (name) => {
    try {
      process.kill(-child.pid, name);
    } catch {
      /* it ended already */
    }
  };
  const done = new Promise((resolve) => {
    const end = (code) => {
      if (over) return;
      over = true;
      resolve({ code });
    };
    child.on('error', (err) => (onText(err.message), end(127)));
    child.on('close', (code) => end(code ?? 1));
    // Something it left running in the background can hold its output open.
    child.on('exit', (code) => setTimeout(end, 300, code ?? 1));
  });
  return {
    done,
    stop() {
      if (!child.pid) return;
      signal('SIGTERM');
      setTimeout(signal, KILL_MS, 'SIGKILL').unref();
    },
  };
}
