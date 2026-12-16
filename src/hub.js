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
          next = { text: await this.readScreen(sessionId, mode) };
        } catch (err) {
          next = { error: err.message };
        }
        // Only news is sent, errors included.
        if (!w.last || next.text !== w.last.text || next.error !== w.last.error) {
          w.last = next;
          for (const c of w.clients) c.send({ type: 'screen', session: sessionId, mode, ...next });
        }
        if (this.watchers.get(key) === w) w.timer = setTimeout(tick, 700);
      };
      w.timer = setTimeout(tick, 0);
    } else if (w.last) {
      client.send({ type: 'screen', session: sessionId, mode, ...w.last });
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

  async readScreen(sessionId, mode) {
    const { machine, paneId } = this.fleet.locate(sessionId);
    if (!machine) throw new Error(tr('Machine is not connected'));
    const params =
      mode === 'history'
        ? { pane_id: paneId, source: 'recent_unwrapped', lines: 1500, format: 'ansi', strip_ansi: false }
        : { pane_id: paneId, source: 'visible', format: 'ansi', strip_ansi: false };
    const res = await machine.call('pane.read', params, { timeoutMs: 8000 });
    return res.read?.text ?? '';
  }

  closeAll() {
    for (const w of this.watchers.values()) clearTimeout(w.timer);
    this.watchers.clear();
    for (const c of this.clients) c.ws.close();
    log.info('closed');
  }
}
