// Lightweight task ledger: every prompt Vicar hands to an agent becomes a task
// whose state follows that agent's herdr status (working -> done/blocked/idle).

import { paths, readKept, writeFileAtomic } from '../config.js';
import { randomToken } from '../crypto.js';

const MAX_TASKS = 200;
const MAX_RESULT = 1500;
const OPEN = ['sent', 'working', 'blocked'];

export class Tasks {
  /** `history` (history.js) keeps for good what this list drops or cuts short; `where` says in which folder a session works. */
  constructor(file = paths.tasks, { history = null, where = () => ({}) } = {}) {
    this.file = file;
    this.history = history;
    this.where = where;
    this.items = readKept(file, [], Array.isArray);
    this.listeners = new Set();
  }

  onChange(fn) {
    this.listeners.add(fn);
  }

  save() {
    if (this.items.length > MAX_TASKS) this.items = this.items.slice(-MAX_TASKS);
    writeFileAtomic(this.file, JSON.stringify(this.items, null, 2));
    for (const fn of this.listeners) fn(this.items);
  }

  create({ sessionId, sessionLabel, text }) {
    // A new prompt to the same session supersedes the previous open task.
    const before = this.items.filter((t) => t.sessionId === sessionId && (t.state === 'sent' || t.state === 'working')).map((t) => [t, t.state]);
    for (const [t] of before) {
      t.state = 'superseded';
      this.history?.task({ ...t, endedAt: Date.now() });
    }
    const task = {
      id: 't_' + randomToken(6),
      sessionId,
      sessionLabel,
      text: text.length > 400 ? text.slice(0, 400) + '…' : text,
      state: 'sent',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.items.push(task);
    this.replaced = { id: task.id, before };
    this.history?.task(task, { text, ...this.where(sessionId) });
    this.save();
    return task;
  }

  /** Its prompt never reached the agent: as if it had not been made. */
  drop(id) {
    const before = this.items.length;
    this.items = this.items.filter((t) => t.id !== id);
    if (this.items.length === before) return;
    this.history?.dropTask(id);
    if (this.replaced?.id === id) {
      for (const [t, state] of this.replaced.before) {
        if (t.state !== 'superseded') continue;
        t.state = state;
        this.history?.task(t);
      }
    }
    this.save();
  }

  /** Apply an agent status transition. Returns the task it completed/blocked, if any. */
  onAgentStatus(sessionId, to) {
    const task = [...this.items].reverse().find((t) => t.sessionId === sessionId && OPEN.includes(t.state));
    if (!task) return null;
    const before = task.state;
    if (to === 'working') task.state = 'working';
    else if (to === 'blocked') task.state = 'blocked';
    else if ((to === 'done' || to === 'idle') && before !== 'sent') task.state = 'done';
    else return null;
    if (task.state === 'done') task.endedAt = Date.now();
    if (task.state === before) return null;
    task.updatedAt = Date.now();
    this.save();
    if (task.state === 'done') this.history?.task(task);
    return task;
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

  /** The orchestrator's short version of the result, for the overview: points separated by "|". */
  setBrief(id, text) {
    const task = this.items.find((t) => t.id === id);
    const points = String(text ?? '').split(/\s*[|\n]\s*/).map((p) => p.replace(/^[-*•]\s+/, '').trim()).filter(Boolean);
    if (!task || !points.length) return;
    task.brief = points.slice(0, 4).map((p) => `- ${p.slice(0, 200)}`).join('\n');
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
    if (t) {
      t.state = 'dismissed';
      this.save();
    }
  }

  /** Everything that is over leaves the list; what still runs stays. */
  dismissFinished() {
    const over = this.items.filter((t) => t.state !== 'dismissed' && !OPEN.includes(t.state));
    for (const t of over) t.state = 'dismissed';
    if (over.length) this.save();
    return over.length;
  }

  recent(limit = 30) {
    return this.items.filter((t) => t.state !== 'dismissed').slice(-limit).reverse();
  }
}
