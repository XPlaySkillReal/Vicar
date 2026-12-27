// What was done and said, kept for good and searchable: every task you gave
// through Vicar with its whole text and answer, and the conversation. The
// lists in tasks.json and transcript.json are only the latest part, cut short.
//
// One file per month (data/history/2026-03.jsonl), only ever added to. A
// record is written anew when it changes; the last one with an id counts.
// Text that looks like it holds a secret is left out.

import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from '../config.js';
import { hasSecret } from '../memory/gate.js';
import { logger } from '../log.js';
import { taskOutcome } from '../../web/js/outcomes.js';

const log = logger('history');
const MAX_TEXT = 20_000;
const FILE = /^\d{4}-\d{2}\.jsonl$/;
const LEFT_OUT = '(left out: looks like it contains a secret)';

const clean = (text) => {
  const t = String(text ?? '').trim();
  return hasSecret(t) ? LEFT_OUT : t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}…` : t;
};

/** All words somewhere in the text; small and capital letters are the same. */
export const wordsIn = (query) => String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);

/** How many came out how on each day in `zone`, oldest first: [{ day, ms, done, open, stopped, failed }]. `ms`: the time they took. */
export function perDay(items, zone, outcomeOf) {
  const opts = { year: 'numeric', month: '2-digit', day: '2-digit' };
  let format;
  try {
    format = new Intl.DateTimeFormat('en-CA', { ...opts, timeZone: zone || undefined });
  } catch {
    format = new Intl.DateTimeFormat('en-CA', opts);
  }
  const days = new Map();
  for (const r of items) {
    const day = format.format(r.at);
    if (!days.has(day)) days.set(day, { day, ms: 0, done: 0, open: 0, stopped: 0, failed: 0 });
    const d = days.get(day);
    d[outcomeOf(r)]++;
    if (r.endedAt) d.ms += r.endedAt - r.at;
  }
  return [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

export class History {
  constructor(dir) {
    this.dir = dir;
    this.open = new Map(); // tasks that may still change: id -> record
    this.fresh = Boolean(dir) && !fs.existsSync(dir); // nothing kept yet
    if (!dir || this.fresh) return;
    // A task may have begun before a restart, in this month or the last.
    for (const file of this.files().slice(0, 2).reverse()) {
      for (const r of this.read(file)) {
        if (r.type !== 'task') continue;
        if (r.endedAt) this.open.delete(r.id);
        else this.open.set(r.id, r);
      }
    }
  }

  /** The months there are, newest first. */
  files() {
    try {
      return fs.readdirSync(this.dir).filter((f) => FILE.test(f)).sort().reverse();
    } catch {
      return [];
    }
  }

  read(file) {
    const out = [];
    for (const line of fs.readFileSync(path.join(this.dir, file), 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const r = JSON.parse(line);
        if (r?.id) out.push(r);
      } catch {
        /* cut off by a crash */
      }
    }
    return out;
  }

  write(record) {
    if (!this.dir) return;
    try {
      ensureDir(this.dir);
      const file = path.join(this.dir, `${new Date(record.at).toISOString().slice(0, 7)}.jsonl`);
      // After a line a crash cut off, begin a new one.
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      let gap = '';
      if (size) {
        const fd = fs.openSync(file, 'r');
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, size - 1);
        fs.closeSync(fd);
        if (last[0] !== 10) gap = '\n';
      }
      fs.appendFileSync(file, `${gap}${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch (err) {
      log.warn(`not written: ${err.message}`);
    }
  }

  /** A task as it is now; `more` has what tasks.json cuts short. */
  task(t, more = {}) {
    const before = this.open.get(t.id);
    const record = {
      id: t.id,
      type: 'task',
      at: t.createdAt,
      state: t.state,
      session: t.sessionId,
      label: t.sessionLabel,
      ...(more.cwd ?? before?.cwd ? { cwd: more.cwd ?? before.cwd } : {}),
      ...(more.machine ?? before?.machine ? { machine: more.machine ?? before.machine } : {}),
      text: more.text !== undefined ? clean(more.text) : (before?.text ?? clean(t.text)),
      ...(t.endedAt ? { endedAt: t.endedAt } : {}),
    };
    const result = more.result !== undefined ? clean(more.result) : (before?.result ?? clean(t.result));
    if (result) record.result = result;
    if (JSON.stringify(record) === JSON.stringify(before)) return;
    // The answer comes a moment after the end: kept in reach for it.
    this.open.set(t.id, record);
    if (this.open.size > 300) this.open.delete(this.open.keys().next().value);
    this.write(record);
  }

  /** It never reached its agent. */
  dropTask(id) {
    const r = this.open.get(id);
    if (!r) return;
    this.open.delete(id);
    this.write({ id, type: 'task', at: r.at, gone: true });
  }

  /** One entry of the conversation, once it is complete. */
  said(e) {
    const text = clean(e.text);
    if (!text || !['user', 'assistant', 'event'].includes(e.role)) return;
    this.write({ id: e.id, type: 'talk', at: e.ts, role: e.role, text });
  }

  /**
   * Newest first. `type`: task | talk; `before`: only older than this moment;
   * `since`: not older than this one; `outcome`: only tasks that came out so
   * (web/js/outcomes.js). Gives { items, more }.
   */
  find({ query = '', type = null, before = Infinity, since = 0, outcome = null, limit = 50 } = {}) {
    const words = wordsIn(query);
    const hits = [];
    for (const file of this.files()) {
      if (Date.parse(`${file.slice(0, 7)}-01T00:00:00Z`) >= before) continue;
      if (hits.length > limit) break; // the older months hold only older ones
      const last = new Map(); // a record stays in the month it began in
      for (const r of this.read(file)) last.set(r.id, r);
      const found = [...last.values()].filter((r) => {
        if (r.gone || (type && r.type !== type) || !(r.at < before) || r.at < since) return false;
        if (outcome && taskOutcome(r) !== outcome) return false;
        if (!words.length) return true;
        const text = [r.text, r.result, r.label, r.cwd, r.machine].filter(Boolean).join('\n').toLowerCase();
        return words.every((w) => text.includes(w));
      });
      hits.push(...found.sort((a, b) => b.at - a.at));
      if (last.size && Math.min(...[...last.values()].map((r) => r.at)) < since) break;
    }
    return { items: hits.slice(0, limit), more: hits.length > limit };
  }

  /** You want none of it kept. */
  clear() {
    for (const f of this.files()) fs.rmSync(path.join(this.dir, f), { force: true });
    this.open.clear();
  }
}
