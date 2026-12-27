// WebSocket hub: pushes live state to browsers and carries microphone audio
// in and synthesized speech out. Also streams the terminal screen of any
// session a browser is looking at, or connects it to the terminal itself.

import { WebSocketServer } from 'ws';
import { tr } from '../web/js/i18n.js';
import { stripAnsi } from '../web/js/ansi.js';
import { speechBubble, trimBubble } from '../web/js/chat-parse.js';
import { LiveTerminal } from './herdr/terminal.js';
import { isFullScreen } from './herdr/pane.js';
import { Transcript, transcriptRef } from './herdr/transcript.js';
import { logger } from './log.js';

const log = logger('hub');
const CHECK_MS = 60 * 1000; // how often it is checked that a browser is still signed in
const AUDIO_FRAME = 1; // [u8 kind][u32 sampleRate LE][int16 PCM LE...]

/** The close code a browser gets when its sign-in no longer counts. */
export const SIGNED_OUT = 4401;

export class Hub {
  constructor({ fleet }) {
    this.fleet = fleet;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
    this.clients = new Set();
    this.watchers = new Map(); // key -> { clients:Set, timer, depth, last: { text } | { error } }
    this.transcripts = new Map(); // sessionId -> Transcript (Claude Code sessions)
    this.speakingUntil = 0;
    this.handlers = {};
    this.checkTimer = setInterval(() => this.dropRevoked(), CHECK_MS);
    this.checkTimer.unref?.();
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

  /** `allowed()`: whether the sign-in this connection was opened with still counts. */
  handleUpgrade(req, socket, head, allowed) {
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, allowed));
  }

  /** Signed out, a new password, a phone unpaired: its open connections end now. */
  dropRevoked() {
    for (const c of [...this.clients]) if (!c.allowed()) this.drop(c);
  }

  drop(client) {
    this.detach(client);
    client.ws.close(SIGNED_OUT, 'signed out');
    // One that does not answer the goodbye is cut off.
    setTimeout(() => client.ws.terminate(), 2000).unref?.();
  }

  detach(client) {
    if (!this.clients.delete(client)) return;
    this.unwatch(client);
    client.term?.close();
    client.term = null;
    this.handlers.close?.(client);
  }

  attach(ws, allowed = () => true) {
    const client = {
      ws,
      allowed,
      audio: true,
      watch: null,
      send: (msg) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
      },
    };
    this.clients.add(client);
    ws.on('message', (data, isBinary) => {
      if (!this.clients.has(client)) return; // already dropped
      if (!client.allowed()) return this.drop(client);
      try {
        this.receive(client, data, isBinary);
      } catch (err) {
        log.warn(`message from a browser: ${err.message}`);
      }
    });
    ws.on('close', () => this.detach(client));
    ws.on('error', () => {});
    this.handlers.open?.(client);
  }

  receive(client, data, isBinary) {
    if (isBinary) return this.handlers.audio?.(client, data);
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    if (msg.type === 'audio') client.audio = Boolean(msg.enabled);
    else if (msg.type === 'watch') this.watch(client, msg.session);
    else if (msg.type === 'unwatch') this.unwatch(client);
    else if (msg.type === 'more' || msg.type === 'less') this.setDepth(client, msg.type === 'more');
    else if (msg.type.startsWith('term.')) this.onTerminal(client, msg);
    else this.handlers.message?.(client, msg);
  }

  on(name, fn) {
    this.handlers[name] = fn;
  }

  broadcast(msg, opts) {
    this.broadcastText(JSON.stringify(msg), opts);
  }

  /** A message that is JSON already. */
  broadcastText(data, { audio = false } = {}) {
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

  // --- a session's own terminal ----------------------------------------------

  /** One per browser. `n` is the browser's number for it, so nothing late reaches the next one. */
  onTerminal(client, msg) {
    if (msg.type === 'term.open') {
      client.term?.close();
      client.term = null;
      const { n } = msg;
      if (typeof msg.session !== 'string') return;
      const { machine, paneId } = this.fleet.locate(msg.session);
      if (!machine || !paneId) return client.send({ type: 'term.closed', n, reason: tr('Machine is not connected') });
      const term = new LiveTerminal({
        machine,
        paneId,
        size: msg,
        takeover: msg.takeover === true,
        onData: (data) => client.send({ type: 'term.data', n, data }),
        onClosed: ({ reason, busy }) => {
          if (client.term === term) client.term = null;
          client.send({ type: 'term.closed', n, reason, busy });
        },
      });
      term.n = n;
      client.term = term;
      term.start();
      return;
    }
    const { term } = client;
    if (!term || term.n !== msg.n) return;
    if (msg.type === 'term.input') term.input(msg.data);
    else if (msg.type === 'term.resize') term.resize(msg);
    else if (msg.type === 'term.scroll') term.scroll(msg);
    else if (msg.type === 'term.close') {
      term.close();
      client.term = null;
    }
  }

  // --- live session screens -------------------------------------------------

  watch(client, sessionId) {
    this.unwatch(client);
    if (!sessionId || typeof sessionId !== 'string') return;
    client.watch = sessionId;
    let w = this.watchers.get(sessionId);
    if (!w) {
      w = { clients: new Set(), timer: null, running: false, last: null, sessionId, depth: BASE_DEPTH, force: false };
      this.watchers.set(sessionId, w);
      w.tick = async () => {
        w.running = true;
        let next;
        try {
          next = await this.readScreen(sessionId, w.force ? null : w.last, w.depth);
        } catch (err) {
          next = { error: err.message };
        }
        w.force = false;
        w.running = false;
        // Only news is sent, errors included; the scrollback only when it changed.
        const last = w.last;
        if (!last || next.text !== last.text || next.error !== last.error || next.history !== last.history || next.more !== last.more || next.below !== last.below || next.prompts?.length !== last.prompts?.length || next.prompts?.at(-1) !== last.prompts?.at(-1)) {
          // What the screen tells about usage (context, limit warnings).
          if (!next.error && next.text !== last?.text) this.onScreen?.(sessionId, next.text);
          w.last = next;
          const msg = screenMessage(w, !last || next.history !== last.history);
          for (const c of w.clients) c.send(msg);
        }
        if (this.watchers.get(sessionId) === w) w.timer = setTimeout(w.tick, w.force ? 0 : 700);
      };
      w.timer = setTimeout(w.tick, 0);
    } else if (w.last) {
      client.send(screenMessage(w, true));
    }
    w.clients.add(client);
  }

  /**
   * Scrolled to the top of what Vicar shows (`more`): four times as much,
   * up to MAX_DEPTH lines; back at the bottom: the usual amount again.
   */
  setDepth(client, more) {
    const w = this.watchers.get(client.watch);
    if (!w) return;
    const depth = more ? Math.min(w.depth * 4, MAX_DEPTH) : BASE_DEPTH;
    // A transcript holds a window of the file: past it, read further back.
    const tx = this.transcripts.get(w.sessionId);
    const grew = more && tx?.loaded && tx.lineCount() <= depth && tx.grow();
    if (depth === w.depth && !grew) return;
    w.depth = depth;
    w.force = true;
    if (w.running) return; // the read under way is followed by one at once
    clearTimeout(w.timer);
    w.timer = setTimeout(w.tick, 0);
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
      this.transcripts.delete(key);
    }
  }

  /**
   * What a session shows. herdr gives colors only for the visible screen;
   * scrollback comes as plain text. So it is the colored screen plus the plain
   * lines that scrolled off above it (read again only when the screen changed).
   */
  async readScreen(sessionId, last = null, depth = BASE_DEPTH) {
    const { machine, paneId } = this.fleet.locate(sessionId);
    if (!machine) throw new Error(tr('Machine is not connected'));
    const read = (params) => machine.call('pane.read', { pane_id: paneId, ...params }, { timeoutMs: 8000 }).then((r) => r.read?.text ?? '');
    const agent = machine.snapshot?.agents?.find((a) => a.pane_id === paneId);
    const tx = this.transcriptFor(sessionId, machine, agent);
    const prompts = machine.promptsFor?.(paneId) ?? [];
    // A conversation we know but whose file is not there yet: nothing was said, so nothing scrolled off.
    const fresh = !tx?.loaded && Boolean(transcriptRef(machine, agent));
    const fullScreen = async () => Boolean(agent) && isFullScreen(machine, paneId);
    return { ...(await this.readText(read, tx, last, depth, { fresh, fullScreen })), prompts };
  }

  async readText(read, tx, last, depth, { fresh, fullScreen }) {
    const text = await read({ source: 'visible', format: 'ansi', strip_ansi: false });
    // Under a speech bubble the transcript may still get the rest of a message.
    if (last && !last.error && last.text === text && last.below === undefined) return last;
    let plain = stripAnsi(text);
    const bubble = tx && speechBubble(plain.split('\n'));
    if (bubble) plain = trimBubble(plain.split('\n'), bubble).join('\n');
    if (tx && (await tx.refresh({ minGapMs: 1500 }))) {
      const from = tx.above(plain);
      const { text: history, more } = tx.render(from, depth);
      // A blank line between the conversation and the screen, as between messages.
      return { text, history: history && history + '\n', more, source: 'transcript', ...(bubble ? { below: tx.renderFrom(from) } : {}) };
    }
    // Lots of scrollback is read only when asked for, and then not on every change.
    if (last?.history !== undefined && depth > BASE_DEPTH && Date.now() - (last.readAt ?? 0) < 3000) return { ...last, text };
    const slow = await fullScreen();
    if (slow && !fresh && last?.history !== undefined && depth <= (last.depth ?? 0) && Date.now() - (last.readAt ?? 0) < SLOW_READ_MS) return { ...last, text };
    const recent = slow && fresh ? '' : await read({ source: 'recent', lines: depth + lineCount(plain), format: 'text' }).catch(() => '');
    const history = scrollbackAbove(recent, plain);
    const more = lineCount(recent) >= depth + lineCount(plain);
    // Agents that redraw everything clear the scrollback for a moment first;
    // keep the old one through that instead of letting the view collapse and jump.
    if (!history && last?.history && (last.emptyReads ?? 0) < 3) return { text, history: last.history, more: last.more, emptyReads: (last.emptyReads ?? 0) + 1, readAt: slow ? Date.now() : last.readAt, depth };
    return { text, history, more, readAt: Date.now(), depth };
  }

  /** Claude Code sessions: their transcript, while it can be read. */
  transcriptFor(sessionId, machine, agent) {
    const ref = transcriptRef(machine, agent);
    let tx = this.transcripts.get(sessionId);
    if (!ref) {
      this.transcripts.delete(sessionId);
      return null;
    }
    if (!tx || tx.id !== ref.id) {
      tx = new Transcript(ref);
      this.transcripts.set(sessionId, tx);
    }
    tx.readTail = ref.read; // the machine may have been edited since: read over its new connection
    return tx.available ? tx : null;
  }

  closeAll() {
    clearInterval(this.checkTimer);
    for (const w of this.watchers.values()) clearTimeout(w.timer);
    this.watchers.clear();
    for (const c of this.clients) {
      c.term?.close();
      c.ws.close();
    }
    log.info('closed');
  }
}

// Lines of scrollback shown at first, and at most after asking for more.
const BASE_DEPTH = 500;
const MAX_DEPTH = 32000;
// How often the scrollback of a full-screen agent is read (see isFullScreen) when there is no transcript.
const SLOW_READ_MS = 30 * 1000;

function lineCount(text) {
  return text ? String(text).replace(/\n+$/, '').split('\n').length : 0;
}

/** What a browser gets: the scrollback only when it changed (or it is new). */
function screenMessage(w, withHistory) {
  const { text, error, history, more, source, prompts, below } = w.last;
  const msg = { type: 'screen', session: w.sessionId, text, error, more: Boolean(more), source: source ?? 'terminal', prompts: prompts ?? [] };
  if (below !== undefined) msg.below = below;
  if (withHistory && history !== undefined) msg.history = history;
  return msg;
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
