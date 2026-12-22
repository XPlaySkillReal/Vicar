// Notifications for paired phones (the Vicar app).
//
// Each phone keeps one long-lived HTTP response open (server-sent events) that
// carries only what it would show as a notification: no session screens, no
// transcript, no state updates. So between events nothing travels and the
// phone's radio can sleep. A comment line every few minutes (the phone picks
// the interval) lets it notice a connection that died silently; after a
// reconnect it sends the last id it saw and gets what it missed.
//
// Event kinds match the phone's switches (devices.js DEFAULT_NOTIFY):
//   attention  an agent or the orchestrator waits for an answer (updated and
//              cleared under the same key, so the phone can replace/remove it)
//   tasks      a task the orchestrator handed out is finished
//   agents     any agent finished its turn
//   replies    the orchestrator answered

import { DEFAULT_NOTIFY, publicDevice } from './devices.js';
import { tr } from '../web/js/i18n.js';

const KEEP_MS = 60 * 60 * 1000; // missed events are replayed for an hour
const KEEP_MAX = 200;

export class Notifier {
  /** `may(urgent)`: whether a phone may ring now (quiet hours). */
  constructor({ devices, may = () => true }) {
    this.devices = devices;
    this.may = may;
    this.waiting = new Map(); // key -> attention event kept for the end of the quiet hours
    this.missed = { tasks: 0, agents: 0 };
    this.streams = new Set();
    this.buffer = [];
    this.lastId = 0;
    this.open = new Map(); // key -> attention event still waiting
    devices.on('removed', (id) => {
      for (const s of this.streams) if (s.deviceId === id) s.end();
    });
  }

  nextId() {
    this.lastId = Math.max(this.lastId + 1, Date.now());
    return this.lastId;
  }

  /** Something to tell the phones. `key` names the thing, so later updates replace it. `asked`: you asked for it just now, so it comes in quiet hours too. */
  send({ asked = false, ...what }) {
    this.release();
    if (!asked && !this.may(what.kind === 'attention')) return this.hold(what);
    return this.deliver(what);
  }

  /** Quiet hours: questions wait for their end, the rest is only counted. */
  hold(what) {
    if (what.kind === 'attention') this.waiting.set(what.key, what);
    else if (what.kind in this.missed) this.missed[what.kind] += 1;
    this.timer ??= setInterval(() => this.release(), 30_000);
    this.timer.unref?.();
    return null;
  }

  /** The quiet hours are over: what still waits for you, and one line about the rest. */
  release() {
    if (!this.timer || !this.may(false)) return;
    clearInterval(this.timer);
    this.timer = null;
    const held = [...this.waiting.values()];
    this.waiting.clear();
    for (const what of held) this.deliver(what);
    for (const [kind, n] of Object.entries(this.missed)) {
      this.missed[kind] = 0;
      if (n) this.deliver({ kind, key: `quiet:${kind}`, title: tr('While it was quiet'), body: kind === 'tasks' ? tr('Finished tasks: {n}', { n }) : tr('Agents that finished: {n}', { n }) });
    }
  }

  deliver({ kind, key, title, body = '', session = null, actions = [] }) {
    const ev = { type: 'notify', id: this.nextId(), ts: Date.now(), kind, key, title, body: String(body).slice(0, 600), session, actions };
    if (kind === 'attention') this.open.set(key, ev);
    this.remember(ev);
    this.fanout(ev);
    return ev;
  }

  /** The thing under `key` is settled (answered, gone): phones remove its notification. */
  clear(key) {
    this.waiting.delete(key);
    const wasOpen = this.open.delete(key);
    if (!wasOpen) return;
    const ev = { type: 'clear', id: this.nextId(), ts: Date.now(), key };
    this.remember(ev);
    this.fanout(ev);
  }

  isOpen(key) {
    return this.open.has(key) || this.waiting.has(key);
  }

  remember(ev) {
    this.buffer.push(ev);
    const cutoff = Date.now() - KEEP_MS;
    while (this.buffer.length > KEEP_MAX || (this.buffer.length && this.buffer[0].ts < cutoff)) this.buffer.shift();
  }

  wants(device, ev) {
    if (ev.type !== 'notify') return true;
    return Boolean({ ...DEFAULT_NOTIFY, ...device.notify }[ev.kind]);
  }

  fanout(ev) {
    for (const s of this.streams) {
      const device = this.devices.get(s.deviceId);
      if (device && this.wants(device, ev)) s.write(ev);
    }
  }

  /**
   * Hold a phone's event stream open. `since` = the last event id it saw (0
   * on first start: then only what still waits for an answer is sent).
   */
  attach(device, req, res, { since = 0, heartbeat = 240 } = {}) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    req.socket.setKeepAlive(true, 60_000);
    req.socket.setNoDelay(true);
    req.socket.setTimeout(0);
    const write = (ev) => res.write(`id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    const stream = { deviceId: device.id, write, end: () => res.end() };

    write({ type: 'hello', id: this.lastId, device: publicDevice(device), open: [...this.open.keys()], heartbeat });
    const replay = new Map();
    if (since > 0) for (const ev of this.buffer) if (ev.id > since) replay.set(ev.id, ev);
    for (const ev of this.open.values()) if (ev.id > since) replay.set(ev.id, ev);
    const current = this.devices.get(device.id) ?? device;
    for (const ev of [...replay.values()].sort((a, b) => a.id - b.id)) if (this.wants(current, ev)) write(ev);

    const timer = setInterval(() => res.write(':\n\n'), heartbeat * 1000);
    timer.unref?.();
    this.streams.add(stream);
    const done = () => {
      clearInterval(timer);
      this.streams.delete(stream);
    };
    res.on('close', done);
    res.on('error', done);
    return stream;
  }

  /** A phone's settings changed: its open streams get the new ones (the app keeps some locally). */
  deviceChanged(id) {
    const device = this.devices.get(id);
    if (!device) return;
    for (const s of this.streams) if (s.deviceId === id) s.write({ type: 'device', id: this.lastId, device: publicDevice(device) });
  }

  /** A test notification to one phone; false when it is not connected. */
  test(deviceId, { title, body }) {
    const ev = { type: 'notify', id: this.nextId(), ts: Date.now(), kind: 'test', key: 'test', title, body, session: null, actions: [] };
    let sent = false;
    for (const s of this.streams) {
      if (s.deviceId !== deviceId) continue;
      s.write(ev);
      sent = true;
    }
    return sent;
  }

  /** How many phones listen right now (per device id). */
  connected() {
    const out = {};
    for (const s of this.streams) out[s.deviceId] = (out[s.deviceId] ?? 0) + 1;
    return out;
  }

  closeAll() {
    clearInterval(this.timer);
    for (const s of this.streams) s.end();
  }
}
