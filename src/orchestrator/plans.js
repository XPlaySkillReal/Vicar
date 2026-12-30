// What the orchestrator planned for later: one of its own commands, and what
// has to be true before it runs. All conditions of a plan must hold at once:
//
//   at / every   not before this time; again and again
//   online       a machine of yours is connected (offline: has been gone for a minute)
//   reach        something else answers: host:port, or a web address
//   done         an agent has finished its turn
//   after        another plan has run, and the agent it gave its task has finished it
//
// Vicar watches them itself, so waiting costs no model call. A plan runs at
// most once per time: it is taken off the list before its command starts. One
// that only had a time and is over an hour late (Vicar was off) does not run;
// you are told, as of one that failed or never came true.
// Repeating plans use up your quota unseen: at most every 15 minutes, not while
// the last run still works, not close to the usage limit, and three failures
// in a row end them. What needs your OK is asked when it is planned (tools.js).

import net from 'node:net';
import { EventEmitter } from 'node:events';
import { readKept, writeFileAtomic } from '../config.js';
import { randomToken } from '../crypto.js';
import { TIME, minutesOf, zonedNow, zonedTime } from '../../web/js/clock.js';
import { planWhen } from '../../web/js/plans.js';
import { tr } from '../../web/js/i18n.js';
import { logger } from '../log.js';

const log = logger('plans');

export const MAX_PLANS = 40;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const LATE = HOUR;
const MIN_EVERY = 15 * MIN;
const KEEP = 14 * DAY; // how long a condition is waited for, unless --until says otherwise
const MAX_FAILS = 3;
const SETTLE = 20_000; // an agent that just got a task may still look idle
const OFFLINE_FOR = MIN;
const WEEK = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const RESTING = new Set(['idle', 'done']);

/** "1h30m" in ms. */
export function parseSpan(text) {
  const t = String(text).replace(/\s+/g, '').toLowerCase();
  const parts = [...t.matchAll(/(\d+)(d|h|min|m)/g)];
  if (!parts.length || parts.map((p) => p[0]).join('') !== t) throw new Error(`"${text}" is not a duration. Write 30m, 2h, 1h30m or 3d.`);
  return parts.reduce((ms, [, n, unit]) => ms + Number(n) * { d: DAY, h: HOUR, min: MIN, m: MIN }[unit], 0);
}

const dayAfter = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** "22:00", "tomorrow 08:00", "fri 08:00", "2026-03-01 08:00" on the user's clock, in ms. */
export function parseWhen(text, zone, now = Date.now()) {
  const t = String(text).trim().toLowerCase();
  const m = /^(?:(\d{4}-\d{2}-\d{2})[t ]|(today|tomorrow|[a-z]{3,9}) )?\s*(\d{1,2}:\d{2})$/.exec(t);
  const time = m?.[3].padStart(5, '0');
  const weekday = m?.[2] && !['today', 'tomorrow'].includes(m[2]) ? WEEK.indexOf(m[2].slice(0, 3)) : null;
  if (!m || !TIME.test(time) || weekday === -1 || (m[1] && Number.isNaN(Date.parse(m[1])))) {
    throw new Error(`"${text}" is not a time. Write 22:00, "tomorrow 08:00", "fri 08:00" or "2026-03-01 08:00" (the user's local time).`);
  }
  const here = zonedNow(zone, new Date(now));
  const on = (day) => zonedTime(zone, day, minutesOf(time));
  let at;
  if (m[1]) at = on(m[1]);
  else if (m[2] === 'tomorrow') at = on(dayAfter(here.day, 1));
  else if (weekday !== null) {
    const ahead = (weekday - here.weekday + 7) % 7;
    at = on(dayAfter(here.day, ahead));
    if (at <= now) at = on(dayAfter(here.day, ahead + 7));
  } else {
    at = on(here.day);
    if (at <= now && !m[2]) at = on(dayAfter(here.day, 1));
  }
  if (at <= now) throw new Error(`"${text}" is in the past.`);
  return at;
}

function parseEvery(text) {
  const t = String(text).trim().toLowerCase();
  if (/^\d/.test(t)) {
    const ms = parseSpan(t);
    if (ms < MIN_EVERY) throw new Error('A plan can repeat every 15 minutes at most.');
    return { ms };
  }
  if (t === 'day' || t === 'daily') return { days: [0, 1, 2, 3, 4, 5, 6] };
  if (t === 'weekday' || t === 'weekdays') return { days: [1, 2, 3, 4, 5] };
  const days = t.split(/[\s,]+/).map((d) => (d.length >= 3 ? WEEK.indexOf(d.slice(0, 3)) : -1));
  if (days.includes(-1)) throw new Error(`"${text}" does not say how often. Write day, weekdays, mon,thu or 6h.`);
  return { days: [...new Set(days)].sort() };
}

// Link-local: where clouds keep the credentials of a machine, and nothing you would wait for.
const LINK_LOCAL = /^(169\.254\.|\[?(fe[89ab][0-9a-f]:|::ffff:(169\.254\.|a9fe:)))/i;

/** "host", "host:port" (22 without one) or a web address, checked. */
function parseTarget(text) {
  const t = String(text).trim();
  if (LINK_LOCAL.test(/^https?:\/\//i.test(t) ? new URL(t).hostname : t)) throw new Error('Vicar does not look at link-local addresses.');
  if (/^https?:\/\//i.test(t)) return new URL(t).href;
  const m = /^([a-z0-9._-]+|\[[0-9a-f:]+\])(?::(\d{1,5}))?$/i.exec(t);
  if (!m || Number(m[2] ?? 22) > 65535 || m[2] === '0') throw new Error(`"${text}" is not an address. Write host:port or a web address.`);
  return `${m[1]}:${m[2] ?? 22}`;
}

/** Whether something answers there. */
export async function answers(target, timeout = 5000) {
  if (/^https?:/i.test(target)) {
    try {
      const res = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(timeout) });
      await res.body?.cancel();
      return res.status < 500;
    } catch (err) {
      return /CERT|SELF_SIGNED|UNABLE_TO/.test(err.cause?.code ?? ''); // its certificate is its own business
    }
  }
  const at = target.lastIndexOf(':');
  return new Promise((resolve) => {
    const socket = net.connect({ host: target.slice(0, at).replace(/^\[|\]$/g, ''), port: Number(target.slice(at + 1)) });
    const end = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeout, () => end(false));
    socket.once('connect', () => end(true));
    socket.once('error', () => end(false));
  });
}

export class Plans extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} [opts.file]
   * @param {object} opts.fleet
   * @param {() => string} [opts.zone]  the user's time zone
   * @param {(plan: object) => Promise<{ok: boolean, text: string, session?: string}>} opts.execute  runs its command
   * @param {(plan: object) => string|null} [opts.obstacle]  why a repeating plan should skip this time
   */
  constructor({ file = null, fleet, zone = () => '', execute, obstacle = () => null, probe = answers, now = () => Date.now() }) {
    super();
    Object.assign(this, { file, fleet, zone, execute, obstacle, probe, now });
    this.running = new Set();
    this.goneSince = new Map(); // machine id -> since when it is not connected
    this.items = [];
    try {
      const saved = file ? readKept(file, [], Array.isArray) : [];
      if (Array.isArray(saved)) this.items = saved.filter((p) => p && typeof p.id === 'string' && p.run?.do).map(renamed);
    } catch (err) {
      log.warn(err.message);
    }
  }

  begin(everyMs = 15_000) {
    // Vicar ended while the step before ran: nobody knows which agent to wait for.
    for (const p of this.items.filter((x) => x.after && !this.items.some((y) => y.id === x.after.id))) this.over(p, tr('The step before it did not run.'));
    this.timer = setInterval(() => this.tick().catch((err) => log.warn(err.message)), everyMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  list() {
    return this.items.map(({ run, ...p }) => p);
  }

  /** The conditions out of what `automate` was given. Throws with what is wrong. */
  conditions({ at, in: span, every, online, offline, reach, done, after, until }) {
    const now = this.now();
    const zone = this.zone();
    const w = {};
    if (at !== undefined && span !== undefined) throw new Error('Give at or in, not both.');
    if (every !== undefined) {
      w.every = parseEvery(every);
      if (w.every.days) {
        const time = String(at ?? '').trim().padStart(5, '0');
        if (!TIME.test(time)) throw new Error('Repeating on days needs the time: every day, at 08:00.');
        Object.assign(w.every, { time, zone });
        w.at = nextOf(w.every, now);
      } else w.at = at !== undefined ? parseWhen(at, zone, now) : now + (span !== undefined ? parseSpan(span) : w.every.ms);
    } else if (at !== undefined) w.at = parseWhen(at, zone, now);
    else if (span !== undefined) w.at = now + parseSpan(span);
    const machine = (ref) => {
      const m = this.fleet.findMachine(ref);
      if (!m) throw new Error(`Unknown machine "${ref}". Known: ${this.fleet.list().map((x) => x.label).join(', ')}. For anything else use reach with host:port.`);
      return { id: m.id, label: m.label };
    };
    if (online !== undefined) w.online = machine(online);
    if (offline !== undefined) w.offline = machine(offline);
    if (reach !== undefined) w.reach = parseTarget(reach);
    if (done !== undefined) {
      const { session: s } = this.fleet.resolve(done);
      w.done = { id: s.id, label: s.name ?? s.id };
    }
    if (after !== undefined) {
      const before = this.items.find((p) => p.id === after);
      if (!before) throw new Error(`No plan ${after}. Call automate without anything for the list.`);
      if (!CHAINS.has(before.command) || before.every) throw new Error('Only a plan that starts an agent or gives one a task, once, can be followed by another.');
      if (done !== undefined || every !== undefined) throw new Error('after goes with neither done nor every.');
      w.after = { id: before.id, label: before.what.slice(0, 80) };
    }
    if (!Object.keys(w).length) throw new Error('Say when: at, in, every, online, offline, reach, done or after.');
    if (until !== undefined) w.until = /^\d+\s*[a-z]/i.test(until) ? now + parseSpan(until) : parseWhen(until, zone, now);
    else if (!w.every && waits(w)) w.until = (w.at ?? now) + KEEP;
    if (w.until <= w.at) throw new Error('until is before the plan starts.');
    return w;
  }

  /** `run`: { do, text?, args? }, what it does; `command` and `what`: that in short, for you to read. */
  add({ run, command, what, ...conditions }) {
    if (this.items.length >= MAX_PLANS) throw new Error(`There are already ${MAX_PLANS} plans.`);
    const plan = { id: `p_${randomToken(4)}`, run, command, what: String(what).slice(0, 400), createdAt: this.now(), ...conditions };
    this.items.push(plan);
    this.changed();
    return plan;
  }

  remove(id) {
    const before = this.items.length;
    this.items = this.items.filter((p) => p.id !== id);
    if (this.items.length === before) return false;
    // The rest of the chain has nothing to wait for any more.
    this.items.filter((p) => p.after?.id === id).forEach((p) => this.remove(p.id));
    this.changed();
    return true;
  }

  /** Its task is out: what comes after it now waits for the agent at `session`. */
  follow(p, session) {
    const s = session && this.fleet.sessions().find((x) => x.id === session);
    for (const next of this.items.filter((x) => x.after?.id === p.id)) {
      if (!session) {
        this.over(next, tr('The step before it did not run.'));
        continue;
      }
      delete next.after;
      const now = this.now();
      Object.assign(next, { done: { id: session, label: s?.name ?? p.what.slice(0, 80) }, since: now });
      if (next.until) next.until = Math.max(next.until, now + KEEP);
    }
    this.changed();
  }

  /** When it runs, in words, on the user's clock. */
  when(p) {
    const time = (ms) => {
      const at = zonedNow(p.every?.zone ?? this.zone(), new Date(ms));
      return `${WEEK[at.weekday]} ${at.day} ${String(Math.floor(at.minutes / 60)).padStart(2, '0')}:${String(at.minutes % 60).padStart(2, '0')}`;
    };
    return planWhen(p, { time, day: (d) => WEEK[d] });
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.watchMachines();
      const probed = new Map(); // one look per address, however many plans wait for it
      await Promise.all(this.items.map((p) => this.look(p, probed)));
    } finally {
      this.ticking = false;
    }
  }

  watchMachines() {
    const now = this.now();
    for (const m of this.fleet.list()) {
      if (m.status === 'online') this.goneSince.delete(m.id);
      else if (!this.goneSince.has(m.id)) this.goneSince.set(m.id, now);
    }
  }

  async look(p, probed) {
    const now = this.now();
    if (this.running.has(p.id)) return;
    if (p.until && now > p.until) return p.every ? void this.remove(p.id) : this.over(p, tr('It did not come true in time.')); // a repeating one is simply done
    if (p.at && now < p.at) return;
    if (p.at && !waits(p) && now - p.at > LATE) {
      if (!p.every) return this.over(p, tr('Vicar was off at that time.'));
      return this.skip(p, tr('Vicar was off at that time.'));
    }
    if (p.done && this.sessionGone(p.done.id)) return this.over(p, tr('The thread it waits for is gone.'));
    if (!(await this.holds(p, probed))) return;
    if (!this.items.includes(p)) return; // taken off meanwhile
    this.fire(p).catch((err) => log.warn(`${p.id}: ${err.message}`));
  }

  sessionGone(id) {
    const { machine } = this.fleet.locate(id);
    return Boolean(machine) && !this.fleet.sessions().some((s) => s.id === id);
  }

  async holds(p, probed) {
    const now = this.now();
    if (p.after) return false; // follow() turns it into `done`
    if (p.online && this.fleet.get(p.online.id)?.status !== 'online') return false;
    if (p.offline && !(this.fleet.get(p.offline.id) && now - (this.goneSince.get(p.offline.id) ?? now) >= OFFLINE_FOR)) return false;
    if (p.done) {
      if (now - (p.since ?? p.createdAt) < SETTLE) return false;
      if (!RESTING.has(this.fleet.sessions().find((s) => s.id === p.done.id)?.status)) return false;
    }
    if (p.reach) {
      if (!probed.has(p.reach)) probed.set(p.reach, Promise.resolve(this.probe(p.reach)).catch(() => false));
      if (!(await probed.get(p.reach))) return false;
    }
    return true;
  }

  async fire(p) {
    if (p.every) {
      const status = p.last?.session ? this.fleet.sessions().find((s) => s.id === p.last.session)?.status : null;
      const why = status === 'working' || status === 'blocked' ? tr('The last run is still working.') : this.obstacle(p);
      if (why) return this.skip(p, why);
      p.at = nextOf(p.every, this.now());
    } else this.items = this.items.filter((x) => x !== p);
    this.running.add(p.id);
    this.changed();
    log.info(`${p.id} runs: ${p.command}`);
    let res;
    try {
      res = await this.execute(p);
    } catch (err) {
      res = { ok: false, text: err.message };
    } finally {
      this.running.delete(p.id);
    }
    if (p.every) {
      p.last = { at: this.now(), ok: res.ok, ...(res.session ? { session: res.session } : {}) };
      p.fails = res.ok ? 0 : (p.fails ?? 0) + 1;
      if (p.fails >= MAX_FAILS) return this.over(p, tr('It failed three times in a row, so it does not repeat any more. {error}', { error: res.text }));
      this.changed();
    }
    if (!p.every) this.follow(p, res.ok ? (res.session ?? targetOf(p)) : null);
    if (!res.ok) this.emit('trouble', { plan: p, text: res.text });
  }

  /** Not this time. */
  skip(p, text) {
    p.at = nextOf(p.every, this.now());
    p.last = { ...p.last, at: this.now(), ok: false, text };
    log.info(`${p.id} skipped: ${text}`);
    this.changed();
  }

  /** It will not run (again). */
  over(p, text) {
    const chain = this.items.some((x) => x.after?.id === p.id);
    if (this.remove(p.id)) this.emit('trouble', { plan: p, text: chain ? `${text} ${tr('What was planned after it does not run either.')}` : text });
  }

  changed() {
    try {
      if (this.file) writeFileAtomic(this.file, JSON.stringify(this.items, null, 1));
    } catch (err) {
      log.warn(`saving failed: ${err.message}`);
    }
    this.emit('change', this.list());
  }
}

const kept = (args, names) => Object.fromEntries(names.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));

/** A plan of an earlier version, whose commands had other names. */
function renamed(p) {
  const { do: tool, args = {} } = p.run;
  const to = {
    start_thread: ['work', { ...kept(args, ['folder', 'prompt', 'title', 'machine', 'agent', 'model', 'effort', 'mode', 'plan', 'attachments']), here: args.worktree !== true }],
    send_message: ['work', kept(args, ['thread', 'prompt', 'now', 'attachments', 'anyway'])],
    interrupt_thread: ['thread', { do: 'stop', threads: [args.thread] }],
    delete_thread: ['thread', { do: 'delete', threads: [args.thread] }],
  }[tool];
  return to ? { ...p, run: { do: to[0], args: to[1] }, command: to[0] } : p;
}

/** Something besides the clock. */
const waits = (p) => Boolean(p.online || p.offline || p.reach || p.done || p.after);

const CHAINS = new Set(['work']);
/** The session a planned `send` goes to. */
const targetOf = (p) => p.target ?? null;

/** The next time a repeating plan is due after `now`. */
function nextOf(every, now) {
  if (every.ms) return now + every.ms;
  const here = zonedNow(every.zone, new Date(now));
  for (let i = 0; i <= 7; i++) {
    const at = zonedTime(every.zone, dayAfter(here.day, i), minutesOf(every.time));
    if (at > now && every.days.includes((here.weekday + i) % 7)) return at;
  }
  return now + DAY;
}
