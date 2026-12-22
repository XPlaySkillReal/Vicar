// Lightweight task ledger: every prompt Vicar hands to an agent becomes a task
// whose state follows that agent's herdr status (working -> done/blocked/idle).

import { paths, readJson, writeFileAtomic } from '../config.js';
import { randomToken } from '../crypto.js';

const MAX_TASKS = 200;

export class Tasks {
  constructor(file = paths.tasks) {
    this.file = file;
    this.items = readJson(file, []);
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
    for (const t of this.items) {
      if (t.sessionId === sessionId && (t.state === 'sent' || t.state === 'working')) t.state = 'superseded';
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
    this.save();
    return task;
  }

  /** Apply an agent status transition. Returns the task it completed/blocked, if any. */
  onAgentStatus(sessionId, to) {
    const task = [...this.items].reverse().find((t) => t.sessionId === sessionId && ['sent', 'working', 'blocked'].includes(t.state));
    if (!task) return null;
    const before = task.state;
    if (to === 'working') task.state = 'working';
    else if (to === 'blocked') task.state = 'blocked';
    else if ((to === 'done' || to === 'idle') && before !== 'sent') task.state = 'done';
    else return null;
    if (task.state === before) return null;
    task.updatedAt = Date.now();
    this.save();
    return task;
  }

  /** You closed the session: its open task will not finish any more. */
  closed(sessionId) {
    const open = this.items.filter((t) => t.sessionId === sessionId && ['sent', 'working', 'blocked'].includes(t.state));
    for (const t of open) t.state = 'dismissed';
    if (open.length) this.save();
  }

  dismiss(id) {
    const t = this.items.find((x) => x.id === id);
    if (t) {
      t.state = 'dismissed';
      this.save();
    }
  }

  recent(limit = 30) {
    return this.items.filter((t) => t.state !== 'dismissed').slice(-limit).reverse();
  }
}
