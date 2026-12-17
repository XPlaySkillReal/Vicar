// Open questions: agents that herdr reports as "blocked" (waiting for an
// approval or an answer), with what they ask read off their screen. The UI
// shows them as cards, the voice reads them out, and an answer picks an
// option the way a person would: arrow keys to it, check, Enter.

import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { agentStatus } from './pane.js';
import { parseQuestion, sameChoice } from './question.js';
import { logger } from '../log.js';
import { tr } from '../../web/js/i18n.js';

const log = logger('questions');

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
      if (!machine) throw new Error(tr('The orchestrator is not connected'));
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
      title: parsed?.title || tr('It is waiting for your answer.'),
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
    return { question: q, changed };
  }

  /** Read an open question again (the screen may have changed). */
  async refresh(sessionId) {
    const q = this.open.get(sessionId);
    if (!q) return null;
    const machine = this.fleet.machines.get(q.machineId);
    if (!machine) return q;
    const { question } = await this.capture(whereOf(q, machine, q.paneId));
    return question;
  }

  clear(sessionId) {
    if (this.open.delete(sessionId)) this.emit('change');
  }

  /**
   * Choose option `index` (0-based). `expect` (the option labels the user saw,
   * by default those of the open question) guards against a dialog that changed
   * in the meantime.
   */
  async answer(sessionId, index, { expect, text } = {}) {
    if (this.busy.has(sessionId)) throw new Error(tr('An answer for that session is already on its way.'));
    const run = this.doAnswer(sessionId, index, { expect, text }).finally(() => this.busy.delete(sessionId));
    this.busy.set(sessionId, run);
    return run;
  }

  /**
   * `text`: your own answer, for an option that is a text field (`free`). It
   * is typed once the highlight is there and sent only if it shows up in place
   * of the option.
   */
  async doAnswer(sessionId, index, { expect, text }) {
    const { machine, paneId } = this.locate(sessionId);
    const read = async () => {
      const s = await this.readScreen(machine, paneId);
      return parseQuestion(s.text, s.ansi);
    };
    const q = await read();
    if (!q?.options?.length) throw new Error(tr('There is no choice to make on its screen right now. Answer it in its terminal.'));
    const stored = this.open.get(sessionId);
    const seen = expect ?? (stored?.options.length ? stored.options.map((o) => o.label) : null);
    if (seen && !sameChoice(q, { options: seen.map((label) => ({ label })) })) {
      // Show what it asks now, so the next answer is about that.
      if (stored) await this.capture(whereOf(stored, machine, paneId));
      throw new Error(tr('The question has changed in the meantime. Look at it again.'));
    }
    if (!Number.isInteger(index) || index < 0 || index >= q.options.length) {
      throw new Error(tr('Pick an option from 1 to {n}.', { n: q.options.length }));
    }
    const own = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, 2000) : '';
    if (text !== undefined && !own) throw new Error(tr('Type your answer first.'));
    if (own && !q.options[index].free) throw new Error(tr('That option takes no text of your own.'));
    if (!own && q.options[index].free) throw new Error(tr('Type your answer first.'));
    if (q.selected === null) throw new Error(tr('Vicar cannot tell which option is highlighted. Answer it in its terminal.'));
    // One key at a time, each checked on screen: some agents drop keys that
    // arrive together, and Enter must only follow on the chosen option.
    let at = q.selected;
    for (let step = 0; at !== index && step < q.options.length * 2; step++) {
      await machine.call('agent.send_keys', { target: paneId, keys: [index > at ? q.keys.next : q.keys.prev] });
      let moved = false;
      for (let attempt = 0; attempt < 5 && !moved; attempt++) {
        await sleep(120 + attempt * 80);
        const now = await read();
        if (now && sameChoice(now, q) && now.selected !== null && now.selected !== at) {
          at = now.selected;
          moved = true;
        }
      }
      if (!moved) break;
    }
    if (at !== index) throw new Error(tr('The highlight did not move to that option, so nothing was confirmed. Answer it in its terminal.'));
    if (own) {
      const mode = q.options[index].free;
      if (mode === 'enter') {
        // Opens the field under the option.
        await machine.call('agent.send_keys', { target: paneId, keys: ['enter'] });
        await sleep(300);
      }
      await machine.call('pane.send_input', { pane_id: paneId, text: own, keys: [] });
      // In place of the option (Claude Code), under it (OpenCode) or in a
      // field of its own near the bottom (Antigravity CLI).
      const start = own.slice(0, 20);
      let shown = false;
      for (let attempt = 0; attempt < 6 && !shown; attempt++) {
        await sleep(150 + attempt * 100);
        const s = await this.readScreen(machine, paneId);
        const o = parseQuestion(s.text, s.ansi)?.options?.[index];
        shown = o
          ? o.label.startsWith(start) || Boolean(o.description?.startsWith(start))
          : mode === 'enter' && s.text.split('\n').slice(-12).some((l) => l.replace(/^[\s┃│║>›❯]+/, '').startsWith(start));
      }
      if (!shown) throw new Error(tr('Your text did not show up in the agent’s answer field, so nothing was sent. Answer it in its terminal.'));
    }
    await machine.call('agent.send_keys', { target: paneId, keys: ['enter'] });
    log.info(`answered ${sessionId}: ${own ? 'own text' : q.options[index].label}`);
    await sleep(700);
    const status = (await agentStatus(machine, paneId)) ?? 'unknown';
    const current = this.open.get(sessionId);
    if (status === 'blocked' && current) {
      // A follow-up dialog (or the same one, if the agent ignored the key).
      await this.capture(whereOf(current, machine, paneId));
    } else if (status !== 'blocked') this.clear(sessionId);
    return { answered: own || q.options[index].label, status, question: q };
  }
}

/** The `capture` argument for a question that is already open. */
function whereOf(q, machine, paneId) {
  return { machine, paneId, sessionId: q.sessionId, label: q.label, machineLabel: q.machine, agent: q.agent, orchestrator: q.orchestrator };
}

function tail(text, n) {
  const lines = String(text ?? '')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''));
  while (lines.length && !lines.at(-1)) lines.pop();
  return lines.slice(-n).join('\n');
}
