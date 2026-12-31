// The task list: every prompt Vicar hands to an agent becomes a task whose
// state follows the turn it was given in. Those Vicar looks after also carry
// what the check found and how far the result got (web/js/results.js).

import { paths, readKept, writeFileAtomic } from '../config.js';
import { randomToken } from '../crypto.js';

const MAX_TASKS = 200;
const MAX_RESULT = 1500;
const OPEN = ['sent', 'working', 'blocked'];

/** With what was found last as `was`: it need not be looked for again while the files are the same. */
const seenIn = (task) => task && { ...task, was: task.gate?.at ? task.gate : task.was };

export class Tasks {
  /** `history` (history.js) keeps for good what this list drops or cuts short; `where` says in which folder a session works. */
  constructor(file = paths.tasks, { history = null, where = () => ({}) } = {}) {
    this.file = file;
    this.history = history;
    this.where = where;
    this.items = readKept(file, [], Array.isArray);
    this.listeners = new Set();
    // Of the time before threads: nobody will say any more how these ended.
    const old = this.items.filter((t) => OPEN.includes(t.state) && !/\/t_/.test(t.sessionId ?? ''));
    for (const t of old) Object.assign(t, { state: 'stopped', endedAt: Date.now() });
    if (old.length) this.save();
  }

  /** Those of a machine that are not over yet, as far as Vicar knows. */
  open(machineId) {
    return this.items.filter((t) => OPEN.includes(t.state) && t.sessionId.startsWith(`${machineId}/`));
  }

  onChange(fn) {
    this.listeners.add(fn);
  }

  save() {
    if (this.items.length > MAX_TASKS) this.items = this.items.slice(-MAX_TASKS);
    writeFileAtomic(this.file, JSON.stringify(this.items, null, 2));
    for (const fn of this.listeners) fn(this.items);
  }

  /** `gate` null: its result is checked when the turn is over (gate.js). */
  create({ sessionId, sessionLabel, text, ...more }) {
    const { merges, was } = seenIn(this.of(sessionId)) ?? {};
    const task = {
      id: 't_' + randomToken(6), // or the one in `more`
      sessionId,
      sessionLabel,
      text: text.length > 400 ? text.slice(0, 400) + '…' : text,
      state: 'sent',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...(merges ? { merges } : {}),
      ...(was ? { was } : {}),
      ...more,
    };
    this.items.push(task);
    this.history?.task(task, { text, ...this.where(sessionId) });
    this.save();
    return task;
  }

  /** The newest one of a thread, unless you took it off the list. */
  of(sessionId) {
    const task = this.items.findLast((t) => t.sessionId === sessionId);
    return task && task.state !== 'dismissed' ? task : null;
  }

  /** What the check or the landing (land.js) found out. */
  set(id, patch) {
    const task = this.items.find((t) => t.id === id);
    if (!task) return;
    Object.assign(task, patch, { updatedAt: Date.now() });
    this.save();
  }

  /** You had more to say in its thread: what was found out so far no longer counts. One that is landing right now goes on. */
  renew(sessionId) {
    const task = this.of(sessionId);
    if (task?.gate !== undefined && !task.land?.step) this.set(task.id, { gate: null, sent: false, found: undefined, land: undefined, was: seenIn(task).was });
  }

  /** Its prompt never reached the agent: as if it had not been made. */
  drop(id) {
    const before = this.items.length;
    this.items = this.items.filter((t) => t.id !== id);
    if (this.items.length === before) return;
    this.history?.dropTask(id);
    this.save();
  }

  /** It runs in another thread than the one it was made for. */
  moved(id, sessionId) {
    const task = this.items.find((t) => t.id === id);
    if (!task) return;
    task.sessionId = sessionId;
    this.save();
  }

  /** The turn these tasks belong to works, or waits for an answer. */
  onStatus(ids, to) {
    const now = this.items.filter((t) => ids.includes(t.id) && OPEN.includes(t.state) && t.state !== to);
    for (const t of now) Object.assign(t, { state: to, updatedAt: Date.now() });
    if (now.length) this.save();
  }

  /** Their turn is over: 'done', 'interrupted' or 'error'. Gives the last of them. */
  ended(ids, state, reply = '') {
    const over = this.items.filter((t) => ids.includes(t.id) && OPEN.includes(t.state));
    for (const t of over) {
      Object.assign(t, { state: state === 'done' ? 'done' : state === 'error' ? 'failed' : 'stopped', updatedAt: Date.now(), endedAt: Date.now() });
      this.history?.task(t);
    }
    const last = over.at(-1) ?? null;
    if (last && reply) this.setResult(last.id, reply);
    else if (over.length) this.save();
    return last;
  }

  /** What the agent answered at the end. */
  setResult(id, text) {
    const task = this.items.find((t) => t.id === id);
    const result = String(text ?? '').trim();
    if (!task || !result) return;
    this.history?.task(task, { result });
    task.result = result.length > MAX_RESULT ? result.slice(0, MAX_RESULT) + '…' : result;
    this.save();
  }

  /** You closed the session: its open task will not finish any more. */
  closed(sessionId) {
    const open = this.items.filter((t) => t.sessionId === sessionId && OPEN.includes(t.state));
    for (const t of open) {
      t.state = 'dismissed';
      this.history?.task({ ...t, state: 'closed', endedAt: Date.now() });
    }
    if (open.length) this.save();
  }

  dismiss(id) {
    const t = this.items.find((x) => x.id === id);
    if (!t) return;
    // With its card go those of the same thread that it stands for.
    for (const x of this.items) if (x === t || (x.sessionId === t.sessionId && x.gate !== undefined && x.createdAt <= t.createdAt)) x.state = 'dismissed';
    this.save();
  }

  /** Everything that is over leaves the list; what still runs, or has not come into the project yet, stays. */
  dismissFinished() {
    const waits = (t) => t.gate !== undefined && this.of(t.sessionId) === t && !t.land?.merged && (!t.gate?.at || t.gate.files > 0);
    const over = this.items.filter((t) => t.state !== 'dismissed' && !OPEN.includes(t.state) && !waits(t));
    for (const t of over) t.state = 'dismissed';
    if (over.length) this.save();
    return over.length;
  }

  recent(limit = 30) {
    return this.items.filter((t) => t.state !== 'dismissed').slice(-limit).reverse();
  }
}
