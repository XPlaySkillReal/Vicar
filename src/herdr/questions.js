// Open questions: agents that herdr reports as "blocked" (waiting for an
// approval or an answer), with what they ask read off their screen. The UI
// shows them as cards, the voice reads them out, and an answer picks an
// option the way a person would: arrow keys to it, check, Enter.

import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { agentStatus } from './pane.js';
import { isDialog, parseQuestion, sameQuestion, takesOwnWords } from './question.js';
import { logger } from '../log.js';
import { tr } from '../../web/js/i18n.js';

const log = logger('questions');

export class Questions extends EventEmitter {
  constructor({ fleet }) {
    super();
    this.fleet = fleet;
    this.open = new Map(); // session id -> question
    this.busy = new Map(); // session id -> running answer
    this.shown = new Map(); // session id -> id of the question the orchestrator saw last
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
    // A dialog only Vicar saw (herdr says done) is over once it is off the screen.
    if (!parsed && machine.dialogs?.has(paneId)) {
      machine.clearDialog(paneId);
      this.clear(sessionId);
      return { question: null, changed: true };
    }
    const prev = this.open.get(sessionId);
    const id = parsed?.id ?? null;
    const q = {
      id, // names what exactly is asked; an answer has to carry it
      sessionId,
      machineId: machine.id,
      paneId,
      label: where.label,
      machine: where.machineLabel ?? machine.label,
      agent: where.agent ?? null,
      orchestrator: where.orchestrator || undefined,
      title: parsed?.title || (parsed?.review ? tr('Check your answers and send them.') : tr('It is waiting for your answer.')),
      heading: parsed?.heading ?? null,
      step: parsed?.step ?? null,
      review: parsed?.review || undefined,
      detail: parsed?.detail ?? '',
      blocks: parsed?.blocks ?? [],
      options: parsed?.options ?? [],
      multi: parsed?.multi ? { submit: Boolean(parsed.multi.submit), own: takesOwnWords(parsed) } : undefined,
      auto: parsed?.auto,
      selected: parsed?.selected ?? null,
      layout: parsed?.layout ?? null,
      // The bottom of the screen, for questions Vicar cannot read as a choice.
      screen: parsed ? '' : tail(screen.text, 14),
      since: prev?.since ?? Date.now(),
      asked: prev && prev.id === id ? prev.asked : Date.now(), // since when it is this question
    };
    const changed = !prev || signature(prev) !== signature(q);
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
    this.shown.delete(sessionId);
    if (this.open.delete(sessionId)) this.emit('change');
  }

  /**
   * Choose option `index` (0-based), or, where several can be ticked, the
   * options in `pick` (and `text`, your own words next to them). `id`: the
   * question the answer is meant for, by default the open one. Nothing is
   * pressed when the screen asks something else by now.
   */
  async answer(sessionId, index, { id, text, pick } = {}) {
    if (this.busy.has(sessionId)) throw new Error(tr('An answer for that session is already on its way.'));
    const run = this.doAnswer(sessionId, index, { id, text, pick }).finally(() => this.busy.delete(sessionId));
    this.busy.set(sessionId, run);
    return run;
  }

  /**
   * `text`: your own answer, for an option that is a text field (`free`). It
   * is typed once the highlight is there and sent only if it shows up in place
   * of the option.
   */
  async doAnswer(sessionId, index, { id, text, pick }) {
    const { machine, paneId } = this.locate(sessionId);
    const read = async () => {
      const s = await this.readScreen(machine, paneId);
      return parseQuestion(s.text, s.ansi);
    };
    const q = await read();
    if (!q?.options?.length) throw new Error(tr('There is no choice to make on its screen right now. Answer it in its terminal.'));
    const stored = this.open.get(sessionId);
    const seen = id ?? stored?.id;
    if (seen && q.id !== seen) {
      // Show what it asks now, so the next answer is about that.
      if (stored) await this.capture(whereOf(stored, machine, paneId));
      throw new Error(tr('The question has changed in the meantime. Look at it again.'));
    }
    if (q.selected === null) throw new Error(tr('Vicar cannot tell which option is highlighted. Answer it in its terminal.'));

    const own = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, 2000) : '';
    let answered;
    if (pick !== undefined) {
      answered = await this.tick(machine, paneId, q, pick, read, own);
    } else {
      if (!Number.isInteger(index) || index < 0 || index >= q.options.length) {
        throw new Error(tr('Pick an option from 1 to {n}.', { n: q.options.length }));
      }
      if (q.multi && !q.options[index].action) throw new Error(tr('Several options can be ticked here. Tick the ones you want and send them.'));
      if (text !== undefined && !own) throw new Error(tr('Type your answer first.'));
      if (own && !q.options[index].free) throw new Error(tr('That option takes no text of your own.'));
      if (!own && q.options[index].free) throw new Error(tr('Type your answer first.'));
      await this.moveTo(machine, paneId, q, index, read);
      if (own) await this.typeOwn(machine, paneId, q, index, own);
      await machine.call('agent.send_keys', { target: paneId, keys: ['enter'] });
      answered = own || q.options[index].label;
    }
    log.info(`answered ${sessionId}: ${text ? 'own text' : answered}`);
    await sleep(700);
    let status = (await agentStatus(machine, paneId)) ?? 'unknown';
    const held = machine.dialogs?.has(paneId); // a dialog herdr never called blocked
    if (held || !['blocked', 'working'].includes(status)) {
      // herdr can say "done" for a moment while the next question is already
      // there: whether it still asks is on the screen.
      const s = await this.readScreen(machine, paneId).catch(() => null);
      if (s && isDialog(parseQuestion(s.text, s.ansi))) status = 'blocked';
      else if (held) machine.clearDialog(paneId);
    }
    const current = this.open.get(sessionId);
    if (status === 'blocked' && current) {
      // A follow-up dialog (or the same one, if the agent ignored the key).
      await this.capture(whereOf(current, machine, paneId));
    } else if (status !== 'blocked') this.clear(sessionId);
    return { answered, status, question: q };
  }

  /**
   * Move the highlight to option `index`, one key at a time, each step checked
   * on screen: some agents drop keys that arrive together, and Enter must only
   * follow on the chosen option.
   */
  async moveTo(machine, paneId, q, index, read) {
    let at = q.selected;
    for (let step = 0; at !== index && step < q.options.length * 2; step++) {
      await machine.call('agent.send_keys', { target: paneId, keys: [index > at ? q.keys.next : q.keys.prev] });
      let moved = false;
      for (let attempt = 0; attempt < 5 && !moved; attempt++) {
        await sleep(120 + attempt * 80);
        const now = await read();
        if (now && sameQuestion(now, q) && now.selected !== null && now.selected !== at) {
          at = now.selected;
          moved = true;
        }
      }
      if (!moved) break;
    }
    if (at !== index) throw new Error(tr('The highlight did not move to that option, so nothing was confirmed. Answer it in its terminal.'));
    q.selected = at;
  }

  /** Type your own answer into the option's field; throws unless it shows up there. */
  async typeOwn(machine, paneId, q, index, own) {
    const mode = q.options[index].free;
    if (q.options[index].typed === own) return;
    if (q.options[index].typed) await this.clearOwn(machine, paneId, index);
    if (mode === 'enter') {
      // Opens the field under the option.
      await machine.call('agent.send_keys', { target: paneId, keys: ['enter'] });
      await sleep(300);
    }
    await machine.call('pane.send_input', { pane_id: paneId, text: own, keys: [] });
    // In place of the option (Claude Code), under it (OpenCode) or in a
    // field of its own near the bottom (Antigravity CLI).
    const start = own.slice(0, 20);
    for (let attempt = 0; attempt < 6; attempt++) {
      await sleep(150 + attempt * 100);
      const s = await this.readScreen(machine, paneId);
      const o = parseQuestion(s.text, s.ansi)?.options?.[index];
      const shown = o
        ? (o.typed ?? o.label).startsWith(start) || Boolean(o.description?.startsWith(start))
        : mode === 'enter' && s.text.split('\n').slice(-12).some((l) => l.replace(/^[\s┃│║>›❯]+/, '').startsWith(start));
      if (shown) return;
    }
    throw new Error(tr('Your text did not show up in the agent’s answer field, so nothing was sent. Answer it in its terminal.'));
  }

  /** Empty the answer field (highlighted) of what was typed there before. */
  async clearOwn(machine, paneId, index) {
    await machine.call('agent.send_keys', { target: paneId, keys: ['ctrl+u'] });
    for (let attempt = 0; attempt < 5; attempt++) {
      await sleep(120 + attempt * 80);
      const s = await this.readScreen(machine, paneId);
      const o = parseQuestion(s.text, s.ansi)?.options?.[index];
      if (o?.free && !o.typed) return;
    }
    throw new Error(tr('There is already text in the agent’s answer field that Vicar could not remove, so nothing was sent. Answer it in its terminal.'));
  }

  /**
   * Tick exactly the options in `pick` (0-based) and send them: move to each
   * option that has to change, press the agent's toggle key, check the box
   * flipped, then go on the way the agent shows (its "Next" row, Enter or Tab).
   * `own`: your own words, typed into the field among the options.
   */
  async tick(machine, paneId, q, pick, read, own = '') {
    if (!q.multi) throw new Error(tr('Only one option can be chosen here.'));
    if (!q.multi.submit) throw new Error(tr('Vicar cannot tell how this agent sends ticked options. Answer it in its terminal.'));
    const want = new Set(Array.isArray(pick) ? pick : []);
    const boxes = q.options.map((o, k) => k).filter((k) => q.options[k].checked !== undefined && !q.options[k].free);
    for (const k of want) {
      if (!boxes.includes(k)) throw new Error(tr('Pick an option from 1 to {n}.', { n: q.options.length }));
    }
    if (own && !takesOwnWords(q)) throw new Error(tr('That option takes no text of your own.'));
    if (!want.size && !own) throw new Error(tr('Tick at least one option.'));
    for (const k of boxes) {
      if (Boolean(q.options[k].checked) === want.has(k)) continue;
      await this.moveTo(machine, paneId, q, k, read);
      await machine.call('agent.send_keys', { target: paneId, keys: [q.multi.toggle] });
      let flipped = false;
      for (let attempt = 0; attempt < 5 && !flipped; attempt++) {
        await sleep(120 + attempt * 80);
        const now = await read();
        flipped = Boolean(now && sameQuestion(now, q) && Boolean(now.options[k].checked) === want.has(k));
        if (flipped) q.options = now.options;
      }
      if (!flipped) throw new Error(tr('The tick did not change on its screen, so nothing was sent. Answer it in its terminal.'));
    }
    // The field ticks itself when something is typed, and unticks when emptied.
    const field = q.options.findIndex((o) => o.free === 'type');
    if (field >= 0 && (own || q.options[field].typed)) {
      await this.moveTo(machine, paneId, q, field, read);
      if (own) await this.typeOwn(machine, paneId, q, field, own);
      else await this.clearOwn(machine, paneId, field);
    }
    const { submit } = q.multi;
    if (submit.option !== undefined) await this.moveTo(machine, paneId, q, submit.option, read);
    await machine.call('agent.send_keys', { target: paneId, keys: [submit.option !== undefined ? 'enter' : submit.key] });
    return boxes
      .filter((k) => want.has(k))
      .map((k) => q.options[k].label)
      .concat(own || [])
      .join(', ');
  }
}

/** What a question card shows, to tell whether it changed. */
function signature(q) {
  return JSON.stringify([q.id, q.title, q.screen, q.step, q.review, q.options.map((o) => [o.label, o.checked, o.typed])]);
}

/** The `capture` argument for a question that is already open. */
function whereOf(q, machine, paneId) {
  return { machine, paneId, sessionId: q.sessionId, label: q.label, machineLabel: q.machine, agent: q.agent, orchestrator: q.orchestrator };
}

/**
 * The last `n` lines of a screen, without frames, rules, scrollbars and runs
 * of empty lines, for a question Vicar cannot read as a choice.
 */
function tail(text, n) {
  const out = [];
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw
      .replace(/\r$/, '')
      .replace(/^(\s*)[┃│║▌▐╹╻](?=\s|$)/, '$1 ')
      .replace(/\s{2,}[┃│║█▐▌▕]\s*$/, '')
      .replace(/\s+$/, '');
    if (/^\s*[─━═▔▁▀▄╌┄┈╍┅┉╭╮╰╯┌┐└┘\-]{8,}\s*$/.test(line)) continue;
    if (!line.trim() && (!out.length || !out.at(-1).trim())) continue;
    out.push(line);
  }
  while (out.length && !out.at(-1).trim()) out.pop();
  const lines = out.slice(-n);
  const pad = Math.min(...lines.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
  return lines.map((l) => l.slice(Number.isFinite(pad) ? pad : 0)).join('\n');
}
