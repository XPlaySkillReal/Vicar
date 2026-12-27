// A session's terminal itself, live in the browser: `herdr terminal session
// control` streams what a terminal has to draw (ANSI, cursor included) and
// takes the raw input back. It runs on the session's machine, reached the way
// that machine is (here, or over its SSH connection), and speaks one JSON
// object per line.

import { StringDecoder } from 'node:string_decoder';
import { setTimeout as sleep } from 'node:timers/promises';
import { tr } from '../../web/js/i18n.js';
import { shQuote } from '../shell.js';
import { EACH_HERDR } from './transports.js';

// Only one client can control a terminal. Our own previous one may still be
// on its way out (page reloaded): ask again before saying it is taken.
const BUSY_TRIES = 4;
const BUSY_WAIT_MS = 400;
// herdr turns us away while anyone reads the terminal's screen, as Vicar does
// all the time ("has a read in progress; retry"): over in a moment,
// or in up to 5 seconds when it is the scrollback of a full-screen agent.
const READING = /read in progress/;
const READING_TRIES = 50;
const READING_WAIT_MS = 200;
// Arrow keys go through herdr, which knows what the program expects (less and
// vim switch them to another form). Typed text before them goes first.
const ARROWS = { A: 'up', B: 'down', C: 'right', D: 'left' };
const SETTLE_MS = 25;
const MAX_LINE = 16 * 1024 * 1024; // of one message; more is no herdr

const clamp = (v, min, max, or) => (Number.isFinite(Number(v)) && v !== null ? Math.min(max, Math.max(min, Math.round(Number(v)))) : or);

export function terminalSize({ cols, rows } = {}) {
  return { cols: clamp(cols, 10, 500, 80), rows: clamp(rows, 4, 300, 24) };
}

/** The names of the arrow keys in `data`, or null when it is anything else. */
export function arrowKeys(data) {
  return /^(?:\x1b\[[ABCD])+$/.test(data) ? [...data.matchAll(/\x1b\[([ABCD])/g)].map((m) => ARROWS[m[1]]) : null;
}

export function controlScript({ socketPath, paneId, cols, rows, takeover }) {
  return [
    // Vicar itself may run inside a herdr pane.
    'unset HERDR_ENV HERDR_SESSION HERDR_CLIENT_SOCKET_PATH;',
    `export HERDR_SOCKET_PATH=${shQuote(socketPath)};`,
    EACH_HERDR,
    `  if [ -n "$h" ] && [ -x "$h" ]; then exec "$h" terminal session control ${shQuote(paneId)} --cols ${cols} --rows ${rows}${takeover ? ' --takeover' : ''}; fi;`,
    'done;',
    'echo "herdr not found" >&2; exit 127',
  ].join(' ');
}

/** The pane's size before we change it, to put back afterwards. */
async function sizeBefore(machine, paneId) {
  const [layout, pane] = await Promise.all([machine.call('pane.layout', { pane_id: paneId }, { timeoutMs: 4000 }), machine.call('pane.get', { pane_id: paneId }, { timeoutMs: 4000 })]);
  const rect = layout.layout?.panes?.find((p) => p.pane_id === paneId)?.rect;
  if (!rect?.width || !rect.height) return null;
  // Beside other panes it has a border, and a column for the scroll bar.
  const border = rect.height - (pane.pane?.scroll?.viewport_rows ?? rect.height);
  return border === 2 ? { cols: rect.width - 3, rows: rect.height - 2 } : { cols: rect.width, rows: rect.height };
}

export class LiveTerminal {
  /**
   * `onData(base64)`: what to draw. `onClosed({ reason, busy })`: it is over,
   * not called after close(); `busy`: someone else controls this terminal.
   */
  constructor({ machine, paneId, size, takeover = false, onData, onClosed }) {
    Object.assign(this, { machine, paneId, size: terminalSize(size), takeover, onData, onClosed });
    this.proc = null;
    this.closed = false;
    this.queue = Promise.resolve();
    this.wroteAt = 0;
  }

  async start() {
    this.before = await sizeBefore(this.machine, this.paneId).catch(() => null);
    let reading = 0;
    let busy = 0; // counted apart: reading is not a try for a terminal that is taken
    while (!this.closed) {
      const end = await this.run().catch((err) => ({ reason: err.message }));
      if (this.closed) return;
      if (!end.drawn && READING.test(end.reason) && ++reading < READING_TRIES) {
        await sleep(READING_WAIT_MS);
        continue;
      }
      if (end.busy && !end.drawn && ++busy < BUSY_TRIES) {
        await sleep(BUSY_WAIT_MS);
        continue;
      }
      this.closed = true;
      return void this.onClosed(end);
    }
  }

  /** One herdr process, until it ends. */
  async run() {
    const { transport } = this.machine;
    if (!transport) throw new Error(tr('Machine is not connected'));
    const started = this.size;
    const proc = await transport.spawn(controlScript({ socketPath: transport.socketPath, paneId: this.paneId, ...this.size, takeover: this.takeover }));
    if (this.closed) return proc.kill();
    this.proc = proc;
    if (this.size !== started) this.write({ type: 'terminal.resize', ...this.size });
    return new Promise((resolve) => {
      let reason = '';
      let drawn = false;
      let buf = '';
      let errors = '';
      const decoder = new StringDecoder('utf8');
      proc.stderr.on('data', (d) => (errors = (errors + d).slice(-500)));
      proc.stdout.on('data', (chunk) => {
        const lines = (buf + decoder.write(chunk)).split('\n');
        buf = lines.pop();
        if (buf.length > MAX_LINE) {
          buf = '';
          return proc.kill();
        }
        for (const line of lines) {
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg?.type === 'terminal.frame' && typeof msg.bytes === 'string') {
            drawn = true;
            if (!this.closed) this.onData(msg.bytes);
          } else if (msg?.type === 'terminal.closed') reason = String(msg.reason ?? '');
        }
      });
      proc.onExit(() => {
        if (this.proc === proc) this.proc = null;
        const busy = /already has an attached client|taken over/.test(reason);
        resolve({ reason: reason || errors.trim().split('\n').at(-1) || tr('The connection to this terminal ended.'), busy, drawn });
      });
    });
  }

  write(msg) {
    if (!this.proc) return;
    this.wroteAt = Date.now();
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  /** Typed or pasted, in order. */
  input(data) {
    if (typeof data !== 'string' || !data) return;
    const keys = arrowKeys(data);
    this.queue = this.queue
      .then(async () => {
        if (this.closed) return;
        if (!keys) return this.write({ type: 'terminal.input', text: data });
        if (!this.proc) return;
        const wait = this.wroteAt + SETTLE_MS - Date.now();
        if (wait > 0) await sleep(wait);
        await this.machine.call('pane.send_keys', { pane_id: this.paneId, keys }, { timeoutMs: 5000 });
      })
      .catch(() => {}); // a lost arrow key shows on the screen
  }

  resize(size) {
    this.size = terminalSize(size);
    this.write({ type: 'terminal.resize', ...this.size });
  }

  scroll({ up, lines, column, row }) {
    this.write({ type: 'terminal.scroll', direction: up ? 'up' : 'down', lines: clamp(lines, 1, 100, 3), column: clamp(column, 0, 500, 0), row: clamp(row, 0, 300, 0) });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const { proc } = this;
    if (!proc) return;
    // With a herdr window open, herdr puts the size back itself.
    if (this.before) this.write({ type: 'terminal.resize', ...this.before });
    this.write({ type: 'terminal.release' });
    proc.stdin.end();
    const timer = setTimeout(() => proc.kill(), 2000);
    timer.unref?.();
    proc.onExit(() => clearTimeout(timer));
  }
}
