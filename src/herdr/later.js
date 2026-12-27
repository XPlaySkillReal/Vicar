// Prompts that wait for an agent to finish its current turn ("send when
// done"). They live on the server, so they go out even with no browser open.
// A restart keeps them (data/later.json), but holds them back: the agent may
// have moved on meanwhile, so you say whether they still go out (`release`).
//
// One prompt per finished turn: after one is sent the agent works again, and
// the next waits for that turn to end. A question the agent asks in between
// ("blocked") holds the queue until it is answered, and an agent stopped at
// its usage limit gets the next prompt only after the reset (`limit`).

import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { readKept, writeFileAtomic } from '../config.js';
import { tr } from '../../web/js/i18n.js';
import { logger } from '../log.js';

const log = logger('later');

const READY = new Set(['idle', 'done']);
const SETTLE_MS = 12000; // after sending, wait this long for "working" before trying the next one
const MAX_PER_SESSION = 10;
const RETRY_MS = 10000; // after a failed send, before the next try

export class Later extends EventEmitter {
  /**
   * @param {object} opts
   * @param {object} opts.fleet  resolve(id) -> {machine, session}; emits 'agent-status' and 'change'
   * @param {(session: object, text: string) => Promise<void>} opts.send
   * @param {(session: object) => Promise<number|null>} [opts.limit]  until when it is stopped at a usage limit
   * @param {string} [opts.file]  where they are kept over a restart; without it, in memory only
   */
  constructor({ fleet, send, file = null, limit = async () => null }) {
    super();
    this.limit = limit;
    this.timers = new Map(); // session id -> wakes its queue after the reset
    this.fleet = fleet;
    this.sendPrompt = send;
    this.file = file;
    this.items = this.load(); // {id, sessionId, text, at, error?, held?, waitUntil?, task?}
    this.sentAt = new Map(); // session id -> time the last queued prompt went out
    this.onStatus = ({ session, to }) => {
      if (!READY.has(to)) return;
      this.sentAt.delete(session.id); // that turn is over
      for (const i of this.items) if (i.sessionId === session.id) {
        delete i.failedAt; // and worth a new try
        delete i.waitUntil;
      }
      this.flush(session.id);
    };
    this.onChange = () => {
      for (const id of new Set(this.items.map((i) => i.sessionId))) this.flush(id);
    };
    fleet.on('agent-status', this.onStatus);
    fleet.on('change', this.onChange);
  }

  load() {
    if (!this.file) return [];
    try {
      const saved = readKept(this.file, [], Array.isArray);
      return (Array.isArray(saved) ? saved : [])
        .filter((i) => i && [i.id, i.sessionId, i.text].every((v) => typeof v === 'string'))
        .map(({ id, sessionId, text, at, task }) => ({ id, sessionId, text, at, ...(task ? { task } : {}), held: true }));
    } catch (err) {
      log.warn(err.message);
      return [];
    }
  }

  list() {
    return this.items.map(({ id, sessionId, text, at, error, held, waitUntil }) => ({ id, sessionId, text, at, ...(error ? { error } : {}), ...(held ? { held } : {}), ...(waitUntil > Date.now() ? { waitUntil } : {}) }));
  }

  /** Held back since a restart: it may go out after all. */
  release(id) {
    const item = this.items.find((i) => i.id === id);
    if (!item) return false;
    delete item.held;
    this.changed();
    this.flush(item.sessionId);
    return true;
  }

  /** Queue `text` for a session; it goes out at once if the agent is not busy. `task`: the orchestrator handed it out. */
  add(sessionId, text, { task = false } = {}) {
    const t = String(text ?? '').trim();
    if (!t) throw new Error(tr('Empty message.'));
    const { session } = this.fleet.resolve(sessionId);
    if (this.items.filter((i) => i.sessionId === session.id).length >= MAX_PER_SESSION) {
      throw new Error(tr('{n} messages are already waiting for this agent.', { n: MAX_PER_SESSION }));
    }
    const item = { id: crypto.randomBytes(6).toString('hex'), sessionId: session.id, text: String(text), at: Date.now(), ...(task ? { task } : {}) };
    this.items.push(item);
    this.changed();
    this.flush(session.id);
    return item;
  }

  cancel(id) {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.id !== id);
    if (this.items.length === before) return false;
    this.changed();
    return true;
  }

  /** The session was closed: nobody is left to send these to. */
  drop(sessionId) {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.sessionId !== sessionId);
    this.sentAt.delete(sessionId);
    if (this.items.length !== before) this.changed();
  }

  /** Send the next prompt of a session if its agent is ready for it. */
  async flush(sessionId) {
    // One held back since a restart waits for you; those after it do not.
    const item = this.items.find((i) => i.sessionId === sessionId && !i.held);
    if (!item || this.sending?.has(sessionId)) return;
    let session;
    try {
      session = this.fleet.resolve(sessionId).session;
    } catch {
      return; // gone for now (machine offline); the item waits
    }
    if (!READY.has(session.status)) return;
    if (item.failedAt && Date.now() - item.failedAt < RETRY_MS) return;
    const sent = this.sentAt.get(sessionId);
    if (sent && Date.now() - sent < SETTLE_MS) return; // the last one may not have started yet
    if (item.waitUntil > Date.now()) return;
    (this.sending ??= new Set()).add(sessionId);
    try {
      const until = await this.limit(session).catch(() => null);
      if (!this.items.includes(item)) return; // cancelled meanwhile
      if (until > Date.now()) {
        item.waitUntil = until;
        clearTimeout(this.timers.get(sessionId));
        const timer = setTimeout(() => this.flush(sessionId), Math.min(until - Date.now() + 50, 2 ** 31 - 1));
        timer.unref?.();
        this.timers.set(sessionId, timer);
        log.info(`${sessionId} is at its usage limit; its next prompt waits until ${new Date(until).toISOString()}`);
        return;
      }
      if (!READY.has(this.fleet.resolve(sessionId).session.status)) return; // started something meanwhile
      await this.sendPrompt(session, item.text);
      this.items = this.items.filter((i) => i !== item);
      this.sentAt.set(sessionId, Date.now());
      log.info(`sent a waiting prompt to ${sessionId}`);
      this.emit('sent', { item, session });
    } catch (err) {
      item.error = err.message;
      item.failedAt = Date.now();
      log.warn(`waiting prompt for ${sessionId} not sent: ${err.message}`);
    } finally {
      this.sending.delete(sessionId);
      this.changed();
    }
  }

  changed() {
    this.save();
    this.emit('change', this.list());
  }

  save() {
    if (!this.file) return;
    const text = JSON.stringify(this.items.map(({ id, sessionId, text: t, at, task }) => ({ id, sessionId, text: t, at, ...(task ? { task } : {}) })));
    if (text === this.saved) return;
    this.saved = text;
    try {
      writeFileAtomic(this.file, text);
    } catch (err) {
      log.warn(`saving failed: ${err.message}`);
    }
  }

  close() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.fleet.off('agent-status', this.onStatus);
    this.fleet.off('change', this.onChange);
  }
}
