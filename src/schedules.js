// Scheduled tasks: "every morning at 8, run the tests and report". Each run
// starts an agent of its own with the prompt you wrote.
//
// They use up your plan while you are not looking, so there are limits, none
// of which an agent can lift: only you create them (web UI, not a tool of the
// orchestrator), a schedule runs at most once a day, never while its last run
// still works or waits for you, not when the agent's known usage limit is
// nearly used up, and a run that was missed (Vicar was off) is not made up
// for. After three failures in a row a schedule pauses itself.

import { EventEmitter } from 'node:events';
import { readKept, writeFileAtomic } from './config.js';
import { randomToken } from './crypto.js';
import { TIME, minutesOf, zonedNow, zonedTime } from '../web/js/clock.js';
import { tr } from '../web/js/i18n.js';
import { logger } from './log.js';

const log = logger('schedules');

export const MAX_SCHEDULES = 20;
const GRACE_MIN = 10; // a run may start this late, not later
const MAX_FAILS = 3;
const MAX_RUNS = 14; // the last ones, for the page
const TEXTS = ['machine', 'cwd', 'kind', 'model', 'effort', 'name', 'prompt', 'zone'];

/** What a request may set, checked. Throws with what is wrong. */
export function scheduleFrom(body) {
  const b = body ?? {};
  const s = {};
  for (const k of TEXTS) {
    if (b[k] !== undefined && typeof b[k] !== 'string') throw new Error(`${k} must be text`);
    s[k] = k === 'prompt' ? (b[k] ?? '') : (b[k] ?? '').trim();
  }
  if (!s.prompt.trim()) throw new Error(tr('Say what it should do.'));
  if (s.prompt.length > 20000) throw new Error(tr('The task is too long.'));
  if (!/^[/~]/.test(s.cwd)) throw new Error(tr('Give the folder as a full path, or starting with ~.'));
  if (!TIME.test(b.time ?? '')) throw new Error(tr('Give the time like 08:00.'));
  const days = [...new Set(Array.isArray(b.days) ? b.days : [])].sort();
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new Error(tr('Pick at least one day.'));
  return { ...s, time: b.time, days, enabled: b.enabled !== false, closeLast: b.closeLast !== false };
}

export class Schedules extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.file
   * @param {(s: object, onFail: (err: Error) => void) => Promise<string>} opts.start  starts the agent, gives its session id; `onFail`: went wrong later
   * @param {(sessionId: string) => string|null} opts.status  of a session; null when it is gone
   * @param {(sessionId: string) => Promise<void>} opts.close
   * @param {(s: object) => string|null} [opts.obstacle]  why it should not run now (usage limit)
   */
  constructor({ file, start, status, close, obstacle = () => null, now = () => new Date() }) {
    super();
    Object.assign(this, { file, start, status, closeSession: close, obstacle, now });
    this.running = new Set();
    this.items = [];
    try {
      const saved = readKept(file, [], Array.isArray);
      if (Array.isArray(saved)) this.items = saved.filter((s) => s && typeof s.id === 'string' && TIME.test(s.time) && Array.isArray(s.days));
    } catch (err) {
      log.warn(err.message);
    }
  }

  begin(everyMs = 20_000) {
    this.timer = setInterval(() => this.tick(), everyMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  list() {
    return this.items.map((s) => ({ ...s, running: this.running.has(s.id) }));
  }

  get(id) {
    return this.items.find((s) => s.id === id) ?? null;
  }

  add(body) {
    const s = scheduleFrom(body);
    if (this.items.length >= MAX_SCHEDULES) throw new Error(tr('There are already {n} scheduled tasks.', { n: MAX_SCHEDULES }));
    const item = { id: 'p_' + randomToken(6), ...s, day: this.passed(s), fails: 0, last: null };
    this.items.push(item);
    this.changed();
    return item;
  }

  update(id, body) {
    const item = this.get(id);
    if (!item) return null;
    const s = scheduleFrom({ ...item, ...body });
    const moved = s.time !== item.time || s.zone !== item.zone || (s.enabled && !item.enabled);
    // Set to a time that is just over: the next one counts, not now.
    Object.assign(item, s, { fails: 0 }, moved && this.passed(s) ? { day: this.passed(s) } : {});
    this.changed();
    return item;
  }

  remove(id) {
    const before = this.items.length;
    this.items = this.items.filter((s) => s.id !== id);
    if (this.items.length !== before) this.changed();
    return this.items.length !== before;
  }

  /** Today's date when its time today is over, else null. */
  passed(s) {
    const { day, late } = this.today(s);
    return late >= 0 ? day : null;
  }

  /** The day where the user is, and how many minutes ago its time was. One the clocks jump over in spring counts right after the jump. */
  today(s) {
    const now = this.now();
    const { day, weekday } = zonedNow(s.zone, now);
    return { day, weekday, late: Math.floor((now.getTime() - zonedTime(s.zone, day, minutesOf(s.time))) / 60_000) };
  }

  isDue(s) {
    const { day, weekday, late } = this.today(s);
    return s.enabled && s.day !== day && s.days.includes(weekday) && late >= 0 && late < GRACE_MIN;
  }

  tick() {
    for (const s of this.items) {
      if (!this.isDue(s)) continue;
      s.day = zonedNow(s.zone, this.now()).day; // whatever comes of it, that was today's
      this.changed();
      this.run(s.id).catch((err) => log.warn(`${s.id}: ${err.message}`));
    }
  }

  /** Run it once; also what "Run now" does. Gives the session id, or null when it was skipped. */
  async run(id) {
    const s = this.get(id);
    if (!s || this.running.has(id)) return null;
    this.running.add(id);
    try {
      const before = s.last?.session ?? null;
      const status = before ? this.status(before) : null;
      if (status === 'working' || status === 'blocked') {
        this.note(s, 'skipped', status === 'blocked' ? tr('The last run still waits for your answer.') : tr('The last run is still working.'), before);
        return null;
      }
      const why = this.obstacle(s);
      if (why) {
        this.note(s, 'skipped', why, before);
        return null;
      }
      // The last one got through: only failures in a row count. (This one may still fail later.)
      if (s.last?.state === 'started') s.fails = 0;
      let session = null;
      session = await this.start(s, (err) => this.failed(s, err, session));
      s.last = { at: Date.now(), state: 'started', session };
      this.keepRun(s, s.last);
      if (before && before !== session && status && s.closeLast) await this.closeSession(before).catch((err) => log.warn(`closing the last run: ${err.message}`));
      return session;
    } catch (err) {
      this.failed(s, err);
      throw err;
    } finally {
      this.running.delete(id);
      this.changed();
    }
  }

  failed(s, err, session = null) {
    s.fails = (s.fails ?? 0) + 1;
    if (s.fails >= MAX_FAILS) s.enabled = false;
    // Went wrong after it had started: that run failed, it is not another one.
    const run = session && s.runs?.findLast((r) => r.session === session && r.state === 'started');
    if (run) Object.assign(run, { state: 'failed', text: String(err.message).slice(0, 200) });
    this.note(s, 'failed', err.message, session ?? s.last?.session ?? null, !run);
  }

  keepRun(s, run) {
    s.runs = [...(s.runs ?? []), { ...run, ...(run.text ? { text: String(run.text).slice(0, 200) } : {}) }].slice(-MAX_RUNS);
  }

  note(s, state, text, session, another = true) {
    s.last = { at: Date.now(), state, text, ...(session ? { session } : {}) };
    if (another) this.keepRun(s, s.last);
    this.changed();
    this.emit('trouble', { schedule: s, state, text, paused: state === 'failed' && !s.enabled });
  }

  changed() {
    try {
      writeFileAtomic(this.file, JSON.stringify(this.items, null, 2));
    } catch (err) {
      log.warn(`saving failed: ${err.message}`);
    }
    this.emit('change', this.list());
  }
}
