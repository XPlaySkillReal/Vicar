// Conversations you had with an agent outside of Vicar, in its terminal or
// another app. An agent's driver turns its live messages into items; the same
// code turns the saved ones into items here, with a Recording in the place of
// the thread. The thread made of it then goes on with the agent's own session.

import { clip, newId } from './util.js';

const MAX_ITEMS = 5000;

/** What a driver uses of a thread, for a conversation that is over. */
export class Recording {
  constructor() {
    this.items = new Map();
    this.meta = {};
    this.turn = null;
    this.now = Date.now();
  }

  /** You said something: a new turn, at `at` (ms). */
  begin(text, at = this.now) {
    this.end();
    this.now = at;
    const id = newId('u_');
    this.turn = { id, at };
    this.item({ id, type: 'user', text });
  }

  end(state = 'done', at = this.now) {
    const { turn } = this;
    if (!turn) return;
    for (const i of this.items.values()) if (i.status === 'running') i.status = 'stopped';
    // Only what you wrote, and nothing after it: no turn that ended.
    this.item({ id: `${turn.id}-end`, type: 'turn', state, ms: Math.max(0, at - turn.at) });
    this.turn = null;
  }

  item(patch) {
    const item = { ...(this.items.get(patch.id) ?? { at: this.now, turn: this.turn?.id ?? null }), ...patch };
    if (typeof item.output === 'string') item.output = clip(item.output, 30_000);
    for (const k of Object.keys(item)) if (item[k] === undefined) delete item[k];
    this.items.set(item.id, item);
    return item;
  }

  /** Decided long ago: shown, but not offered to be carried out. */
  proposePlan(text) {
    return this.item({ id: newId('p_'), type: 'plan', text, state: 'replaced' });
  }

  todos(list) {
    if (this.turn && list.length) this.item({ id: `${this.turn.id}-todos`, type: 'todos', list });
  }

  notice(text) {
    return this.item({ id: newId('n_'), type: 'notice', level: 'info', text });
  }

  turnStarted() {}
  session() {}
  context() {}
  delta() {}

  /** The items, oldest first; of a very long conversation the end. */
  list() {
    this.end();
    return [...this.items.values()].slice(-MAX_ITEMS);
  }
}
