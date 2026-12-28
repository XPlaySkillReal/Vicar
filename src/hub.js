// WebSocket hub: pushes live state to browsers and carries microphone audio
// in and synthesized speech out. Also passes on what happens in the thread a
// browser is looking at.

import { WebSocketServer } from 'ws';
import { tr } from '../web/js/i18n.js';
import { logger } from './log.js';

const log = logger('hub');
const CHECK_MS = 60 * 1000; // how often it is checked that a browser is still signed in
const PING_MS = 30 * 1000; // a browser that did not answer the last ping by the next one is gone
const AUDIO_FRAME = 1; // [u8 kind][u32 sampleRate LE][int16 PCM LE...]

/** The close code a browser gets when its sign-in no longer counts. */
export const SIGNED_OUT = 4401;

export class Hub {
  constructor({ fleet }) {
    this.fleet = fleet;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
    this.clients = new Set();
    this.speakingUntil = 0;
    this.handlers = {};
    this.checkTimer = setInterval(() => this.dropRevoked(), CHECK_MS);
    this.checkTimer.unref?.();
    this.pingTimer = setInterval(() => this.dropSilent(), PING_MS);
    this.pingTimer.unref?.();
    fleet.on('items', ({ machineId, thread, ...more }) => {
      let data = null;
      for (const c of this.clients) {
        const w = c.watch;
        if (!w || w.machine.id !== machineId || w.threadId !== thread) continue;
        const msg = { type: 'items', thread: w.id, ...more };
        if (!w.ready) w.early.push(msg);
        else if (c.ws.readyState === c.ws.OPEN) c.ws.send((data ??= JSON.stringify(msg)));
      }
    });
    // After an interruption nothing is certain: everything of it again.
    fleet.on('machine-online', (id) => {
      for (const c of this.clients) if (c.watch?.session.startsWith(`${id}/`) || c.watch?.machine.id === id) this.watch(c, c.watch.session);
    });
  }

  get speaking() {
    return Date.now() < this.speakingUntil;
  }

  /** Is a page of Vicar open anywhere: in a browser, the desktop app, the phone app? */
  get present() {
    return this.clients.size > 0;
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

  /** A laptop that went to sleep or a phone without network never says goodbye. */
  dropSilent() {
    for (const c of [...this.clients]) {
      if (!c.answered) {
        this.detach(c);
        c.ws.terminate();
        continue;
      }
      c.answered = false;
      if (c.ws.readyState === c.ws.OPEN) c.ws.ping();
    }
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
    this.handlers.close?.(client);
  }

  attach(ws, allowed = () => true) {
    const client = {
      ws,
      allowed,
      audio: true,
      answered: true, // the last ping
      watch: null,
      hidden: false,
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
    ws.on('pong', () => (client.answered = true));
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
    else if (msg.type === 'watch') this.watch(client, msg.thread);
    else if (msg.type === 'hidden') client.hidden = Boolean(msg.hidden);
    else if (msg.type === 'unwatch') this.unwatch(client);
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

  // --- the thread a browser looks at --------------------------------------------

  /** Whether someone has this thread open and can see it right now: a tab in the background does not count. */
  isWatched(id) {
    return [...this.clients].some((c) => c.watch?.session === id && !c.hidden);
  }

  async watch(client, session) {
    this.unwatch(client);
    if (typeof session !== 'string') return;
    const { machine, threadId, thread } = this.fleet.locate(session);
    if (!machine || !thread) return client.send({ type: 'thread', thread: session, error: thread ? tr('Machine is not connected') : tr('This thread is gone.') });
    // A machine whose agents run here keeps its threads on this one's host.
    const on = machine.local ?? machine;
    const w = (client.watch = { session, id: session, machine: on, threadId, ready: false, early: [] });
    try {
      const res = await on.watch(threadId);
      if (client.watch !== w) return on.unwatch(threadId);
      client.send({ type: 'thread', thread: session, ...res });
      w.ready = true;
      for (const msg of w.early) client.send(msg);
    } catch (err) {
      if (client.watch === w) client.watch = null;
      client.send({ type: 'thread', thread: session, error: err.message });
    }
  }

  unwatch(client) {
    const w = client.watch;
    client.watch = null;
    if (w?.ready) w.machine.unwatch(w.threadId);
  }

  closeAll() {
    clearInterval(this.checkTimer);
    clearInterval(this.pingTimer);
    for (const c of this.clients) c.ws.close();
    log.info('closed');
  }
}
