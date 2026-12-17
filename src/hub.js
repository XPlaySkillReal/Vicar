// WebSocket hub: pushes live state to browsers and carries microphone audio
// in and synthesized speech out. Also streams the terminal screen of any
// session a browser is looking at.

import { WebSocketServer } from 'ws';
import { tr } from '../web/js/i18n.js';
import { logger } from './log.js';

const log = logger('hub');
const AUDIO_FRAME = 1; // [u8 kind][u32 sampleRate LE][int16 PCM LE...]

export class Hub {
  constructor({ fleet }) {
    this.fleet = fleet;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
    this.clients = new Set();
    this.watchers = new Map(); // key -> { clients:Set, timer, last: { text } | { error } }
    this.speakingUntil = 0;
    this.handlers = {};
  }

  get speaking() {
    return Date.now() < this.speakingUntil;
  }

  /** Does any connected browser have its speaker on? */
  get hasListeners() {
    return [...this.clients].some((c) => c.audio);
  }

  stopSpeaking() {
    this.speakingUntil = 0;
    this.broadcast({ type: 'tts.stop' });
  }

  handleUpgrade(req, socket, head) {
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws));
  }

  attach(ws) {
    const client = {
      ws,
      audio: true,
      watch: null,
      send: (msg) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
      },
    };
    this.clients.add(client);
    ws.on('message', (data, isBinary) => {
      if (isBinary) return this.handlers.audio?.(client, data);
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type === 'audio') client.audio = Boolean(msg.enabled);
      else if (msg.type === 'watch') this.watch(client, msg.session, msg.mode);
      else if (msg.type === 'unwatch') this.unwatch(client);
      else this.handlers.message?.(client, msg);
    });
    ws.on('close', () => {
      this.unwatch(client);
      this.clients.delete(client);
      this.handlers.close?.(client);
    });
    ws.on('error', () => {});
    this.handlers.open?.(client);
  }

  on(name, fn) {
    this.handlers[name] = fn;
  }

  broadcast(msg, { audio = false } = {}) {
    const data = JSON.stringify(msg);
    for (const c of this.clients) {
      if (audio && !c.audio) continue;
      if (c.ws.readyState === c.ws.OPEN) c.ws.send(data);
    }
  }

  sendAudio(pcm, sampleRate) {
    const header = Buffer.alloc(5);
    header.writeUInt8(AUDIO_FRAME, 0);
    header.writeUInt32LE(sampleRate, 1);
    const frame = Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]);
    this.speakingUntil = Math.max(this.speakingUntil, Date.now()) + (pcm.length / sampleRate) * 1000;
    for (const c of this.clients) {
      if (c.audio && c.ws.readyState === c.ws.OPEN) c.ws.send(frame);
    }
  }

  // --- live session screens -------------------------------------------------

  watch(client, sessionId, mode = 'screen') {
    this.unwatch(client);
    if (!sessionId) return;
    const key = `${sessionId}|${mode}`;
    client.watch = key;
    let w = this.watchers.get(key);
    if (!w) {
      w = { clients: new Set(), timer: null, last: null, sessionId, mode };
      this.watchers.set(key, w);
      const tick = async () => {
        let next;
        try {
          next = await this.readScreen(sessionId, mode, w.last);
        } catch (err) {
          next = { error: err.message };
        }
        // Only news is sent, errors included; the scrollback only when it changed.
        if (!w.last || next.text !== w.last.text || next.error !== w.last.error || next.history !== w.last.history) {
          const msg = { type: 'screen', session: sessionId, mode, text: next.text, error: next.error };
          if (next.history !== undefined && next.history !== w.last?.history) msg.history = next.history;
          w.last = next;
          for (const c of w.clients) c.send(msg);
        }
        if (this.watchers.get(key) === w) w.timer = setTimeout(tick, 700);
      };
      w.timer = setTimeout(tick, 0);
    } else if (w.last) {
      client.send({ type: 'screen', session: sessionId, mode, text: w.last.text, error: w.last.error, history: w.last.history });
    }
    w.clients.add(client);
  }

  unwatch(client) {
    const key = client.watch;
    client.watch = null;
    if (!key) return;
    const w = this.watchers.get(key);
    if (!w) return;
    w.clients.delete(client);
    if (!w.clients.size) {
      clearTimeout(w.timer);
      this.watchers.delete(key);
    }
  }

  /**
   * What a session shows. herdr gives colors only for the visible screen;
   * scrollback comes as plain text. So 'screen' is the colored screen plus the
   * plain lines that scrolled off above it (read again only when the screen
   * changed), and 'history' the whole scrollback, unwrapped.
   */
  async readScreen(sessionId, mode, last = null) {
    const { machine, paneId } = this.fleet.locate(sessionId);
    if (!machine) throw new Error(tr('Machine is not connected'));
    const read = (params) => machine.call('pane.read', { pane_id: paneId, ...params }, { timeoutMs: 8000 }).then((r) => r.read?.text ?? '');
    if (mode === 'history') return { text: await read({ source: 'recent_unwrapped', lines: 1500, format: 'text' }) };
    const text = await read({ source: 'visible', format: 'ansi', strip_ansi: false });
    if (last && !last.error && last.text === text) return last;
    const recent = await read({ source: 'recent', lines: SCROLLBACK_LINES, format: 'text' }).catch(() => '');
    const history = scrollbackAbove(recent, stripAnsi(text));
    // Agents that redraw everything (Claude Code) clear the scrollback for a
    // moment first; keep the old one through that instead of letting the
    // view collapse and jump.
    if (!history && last?.history && (last.emptyReads ?? 0) < 3) return { text, history: last.history, emptyReads: (last.emptyReads ?? 0) + 1 };
    return { text, history };
  }

  closeAll() {
    for (const w of this.watchers.values()) clearTimeout(w.timer);
    this.watchers.clear();
    for (const c of this.clients) c.ws.close();
    log.info('closed');
  }
}

const SCROLLBACK_LINES = 500;

function stripAnsi(text) {
  return String(text).replace(/\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g, '');
}

/**
 * The lines of `recent` (scrollback + screen, plain) above the visible
 * `screen`. Where the screen starts is found by its first lines, near where
 * the line count puts it: agents redraw, so the two need not line up exactly.
 */
export function scrollbackAbove(recent, screen) {
  const all = String(recent).replace(/\n+$/, '').split('\n');
  const vis = String(screen).replace(/\n+$/, '').split('\n');
  const expected = Math.max(0, all.length - vis.length);
  const first = vis.findIndex((l) => l.trim());
  let start = expected;
  if (first >= 0) {
    const probe = vis.slice(first, first + 3).map((l) => l.trimEnd());
    const fits = (i) => i >= 0 && probe.every((l, k) => (all[i + first + k] ?? '').trimEnd() === l);
    for (const d of [0, 1, -1, 2, -2, 3, -3, 4, -4]) {
      if (fits(expected + d)) {
        start = expected + d;
        break;
      }
    }
  }
  const lines = all.slice(0, Math.max(0, start));
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  return lines.join('\n');
}
