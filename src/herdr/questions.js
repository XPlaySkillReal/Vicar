// Open questions: agents that herdr reports as "blocked" (waiting for an
// approval or an answer), with what they ask read off their screen. The UI
// shows them as cards, the voice reads them out, and an answer picks an
// option the way a person would: arrow keys to it, check, Enter.

import { EventEmitter } from 'node:events';
import { parseQuestion, sameChoice } from './question.js';
import { logger } from '../log.js';

const log = logger('questions');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Questions extends EventEmitter {
  constructor({ fleet }) {
    super();
    this.fleet = fleet;
    this.open = new Map(); // session id -> question
    this.busy = new Map(); // session id -> running answer
  }

  list() {
    return [...this.open.values()];
  }

  get(sessionId) {
    return this.open.get(sessionId) ?? null;
  }

  /** Where a session lives: a fleet session, or the orchestrator's own pane. */
  locate(sessionId) {
    const q = this.open.get(sessionId);
    if (q?.orchestrator) {
      const machine = this.fleet.machines.get(q.machineId);
      if (!machine) throw new Error('The orchestrator is not connected');
      return { machine, paneId: q.paneId };
    }
    const { machine, session } = this.fleet.resolve(sessionId);
    return { machine, paneId: session.paneId };
  }

  async readScreen(machine, paneId) {
    const [text, ansi] = await Promise.all(
      ['text', 'ansi'].map((format) => machine.call('pane.read', { pane_id: paneId, source: 'visible', format }).then((r) => r.read?.text ?? '')),
    );
    return { text, ansi };
  }

  /**
   * Read what a blocked agent asks and keep it as an open question.
   * @param {object} where { machine, paneId, sessionId, label, machineLabel, agent, orchestrator? }
   */
  async capture(where) {
    const { machine, paneId, sessionId } = where;
    let screen;
    try {
      screen = await this.readScreen(machine, paneId);
    } catch (err) {
      log.debug(`reading ${sessionId} failed: ${err.message}`);
      screen = { text: '', ansi: '' };
    }
    const parsed = parseQuestion(screen.text, screen.ansi);
    const prev = this.open.get(sessionId);
    const q = {
      sessionId,
      machineId: machine.id,
      paneId,
      label: where.label,
      machine: where.machineLabel ?? machine.label,
      agent: where.agent ?? null,
      orchestrator: where.orchestrator || undefined,
      title: parsed?.title || 'It is waiting for your answer.',
      detail: parsed?.detail ?? '',
      options: parsed?.options ?? [],
      selected: parsed?.selected ?? null,
      layout: parsed?.layout ?? null,
      // The bottom of the screen, for questions Vicar cannot read as a choice.
      screen: parsed ? '' : tail(screen.text, 14),
      since: prev?.since ?? Date.now(),
    };
    const changed = !prev || prev.title !== q.title || !sameChoice(prev, q) || prev.screen !== q.screen;
    this.open.set(sessionId, q);
    if (changed) this.emit('change');
    return { question: q, changed, isNew: !prev };
  }

  /** Read an open question again (the screen may have changed). */
  async refresh(sessionId) {
    const q = this.open.get(sessionId);
    if (!q) return null;
    const machine = this.fleet.machines.get(q.machineId);
    if (!machine) return q;
    const { question } = await this.capture({ machine, paneId: q.paneId, sessionId, label: q.label, machineLabel: q.machine, agent: q.agent, orchestrator: q.orchestrator });
    return question;
  }

  clear(sessionId) {
    if (this.open.delete(sessionId)) this.emit('change');
  }

  /**
   * Choose option `index` (0-based). `expect` (option labels the user saw)
   * guards against a dialog that changed in the meantime.
   */
  async answer(sessionId, index, { expect } = {}) {
    if (this.busy.has(sessionId)) throw new Error('An answer for that session is already on its way.');
    const run = this.doAnswer(sessionId, index, { expect }).finally(() => this.busy.delete(sessionId));
    this.busy.set(sessionId, run);
    return run;
  }

  async doAnswer(sessionId, index, { expect }) {
    const { machine, paneId } = this.locate(sessionId);
    const read = async () => {
      const s = await this.readScreen(machine, paneId);
      return parseQuestion(s.text, s.ansi);
    };
    const q = await read();
    if (!q?.options?.length) throw new Error('There is no choice to make on its screen right now. Answer it in its terminal.');
    if (expect && !sameChoice(q, { options: expect.map((label) => ({ label })) })) {
      throw new Error('The question has changed in the meantime. Look at it again.');
    }
    if (!Number.isInteger(index) || index < 0 || index >= q.options.length) {
      throw new Error(`Pick an option from 1 to ${q.options.length}.`);
    }
    if (q.selected === null) throw new Error('Vicar cannot tell which option is highlighted. Answer it in its terminal.');
    const delta = index - q.selected;
    if (delta !== 0) {
      const key = delta > 0 ? q.keys.next : q.keys.prev;
      await machine.call('agent.send_keys', { target: paneId, keys: Array(Math.abs(delta)).fill(key) });
      // Only press Enter once the highlight is visibly on the chosen option.
      let ok = false;
      for (let attempt = 0; attempt < 6 && !ok; attempt++) {
        await sleep(150 + attempt * 100);
        const now = await read();
        ok = Boolean(now && sameChoice(now, q) && now.selected === index);
      }
      if (!ok) throw new Error('The highlight did not move to that option, so nothing was confirmed. Answer it in its terminal.');
    }
    await machine.call('agent.send_keys', { target: paneId, keys: ['enter'] });
    log.info(`answered ${sessionId}: ${q.options[index].label}`);
    await sleep(700);
    const status = await machine
      .call('agent.get', { target: paneId })
      .then((r) => r.agent?.agent_status ?? 'unknown')
      .catch(() => 'unknown');
    const current = this.open.get(sessionId);
    if (status === 'blocked' && current) {
      // A follow-up dialog (or the same one, if the agent ignored the key).
      await this.capture({ machine, paneId, sessionId, label: current.label, machineLabel: current.machine, agent: current.agent, orchestrator: current.orchestrator });
    } else if (status !== 'blocked') this.clear(sessionId);
    return { answered: q.options[index].label, status, question: q };
  }
}

function tail(text, n) {
  const lines = String(text ?? '')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''));
  while (lines.length && !lines.at(-1)) lines.pop();
  return lines.slice(-n).join('\n');
}
