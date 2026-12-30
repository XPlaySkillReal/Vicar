// The conversation loop: queues what the user says (and what happens in the
// threads), hands one message at a time to the orchestrator agent (brain.js),
// passes what it writes to the UI and the voice, carries out the tools it
// calls, and handles confirmations for risky ones.

import { EventEmitter } from 'node:events';
import { Brain } from './brain.js';
import { ToolRunner, contextChanges, fleetContext } from './tools.js';
import { quoted, userTurn } from './prompt.js';
import { Audit } from './audit.js';
import { confirmationAnswer, heldAnswer, picksOption } from './confirm.js';
import { LOCAL_ID } from '../fleet/fleet.js';
import { readKept, writeFileAtomic } from '../config.js';
import { randomToken } from '../crypto.js';
import { logger } from '../log.js';
import { spokenLine, spokenQuestion } from '../voice/speech.js';
import { spokenLanguage } from '../voice/tts.js';
import { tr, trError } from '../../web/js/i18n.js';
import { MAX_FILES } from '../attachments.js';
import { headline } from '../../web/js/headline.js';

const log = logger('orchestrator');
const TRANSCRIPT_MAX = 200;
const SAVE_MS = 1000;
const CONFIRM_TIMEOUT_MS = 90 * 1000;
const FULL_CONTEXT_TURNS = 30; // a long conversation gets compacted: the whole snapshot again
const MAX_TITLE = 80; // characters spoken of a confirmation's title, so that "yes or no" always follows
const MAX_SEEN = 500;
const MAX_UNHEARD = 20;
const RETRY_START_MS = 30 * 1000;
const LIMIT_PAUSE_MS = 20 * 60 * 1000; // after "usage limit reached", how long events do not go to its agent

// What waits for your answer once it has asked you something.
const GIVES_WORK = new Set(['send_message', 'start_thread', 'implement_plan', 'run_command', 'answer_thread', 'automate']);

/** What a part of an event turn is about, for what the turn may do (scope.js). */
const aboutOf = (p) => p.from ?? (p.session ? { session: p.session } : null);

/** Events it could not be told when they came, before what it gets now. */
function withLate(late, content) {
  if (!late.length) return content;
  const lines = late.map((p) => `(${new Date(p.at).toISOString().slice(0, 16).replace('T', ' ')} UTC) ${p.text.length > 2500 ? `${p.text.slice(0, 2500)} …` : p.text}`);
  return `[Vicar event] These events came while you could not be reached; the user has only seen a short notice of each. Mention what still matters:\n${lines.join('\n')}\n\n${content}`;
}

const firstAnswer = (languages, read) => languages.map(read).find((a) => a != null) ?? null;

export class Orchestrator extends EventEmitter {
  constructor({ settings, fleet, tasks, memory = null, usage = null, attachments = null, souffleur = null, plans = null, notes = null, worktrees = null, actions = null, overlap = null, history = null, file = null, audit = null, ultra = null }) {
    super();
    this.ultra = ultra; // supervisor.js; the page can switch it on
    this.settings = settings;
    this.fleet = fleet;
    this.tasks = tasks;
    this.memory = memory;
    this.usage = usage;
    this.attachments = attachments;
    this.notes = notes;
    this.overlap = overlap;
    this.history = history;
    this.audit = new Audit(audit);
    this.question = null; // what it asked you about a task: { id, text, why, options, request, entry }
    this.held = null; // your message, waiting for "send anyway or new session?"
    this.pending = []; // files attached to your next message: [{id, name, type, size}]
    this.runner = new ToolRunner({
      fleet,
      tasks,
      settings,
      memory,
      usage,
      attachments,
      souffleur,
      plans,
      notes,
      worktrees,
      actions,
      history,
      audit: this.audit,
      ultra,
      confirm: (ask) => this.requestConfirm(ask),
    });
    this.brain = new Brain({ settings, fleet, onTool: (call) => this.onTool(call) });
    this.brainError = null;
    this.brainStarting = false;
    this.lastStart = { at: 0, key: '' };
    this.queue = [];
    this.busy = false;
    this.current = null; // { entry, abort, item }
    this.currentEmit = null;
    this.file = file; // the conversation, kept over a restart
    this.transcript = this.loadTranscript();
    this.asking = null; // the confirmation you are asked for now
    this.confirmLine = []; // asked after it
    this.lastContext = null;
    this.toldUltra = null; // whether its agent believes Ultra is on
    this.seenEnds = new Set(); // turns whose end the agent has read itself
    this.unheard = []; // events it could not be told: they come with its next turn
  }

  /** Whether the orchestrator itself has read the end of this turn (or waited for it). */
  sawEnd(turn) {
    return this.seenEnds.has(turn);
  }

  start() {
    this.settings.onChange((_v, patch) => {
      if (patch.orchestrator) this.startBrain({ force: true });
    });
    this.fleet.on('change', () => this.startBrain());
    // Start (or pick up) the agent early so the first answer is quick.
    setTimeout(() => this.startBrain({ force: true }), 3000).unref?.();
  }

  stop() {
    this.saveTranscript();
    this.brain.dispose();
  }

  // --- the orchestrator agent -------------------------------------------------

  /** Start or adopt the agent; quietly retried while its machine is not online yet. */
  startBrain({ force = false } = {}) {
    const o = this.settings.get().orchestrator;
    const key = JSON.stringify([o.machine, o.agent, o.models, o.language]);
    if (!force) {
      if (this.brainStarting || this.brain.state || this.busy) return;
      if (this.lastStart.key === key && Date.now() - this.lastStart.at < RETRY_START_MS) return;
      const m = this.fleet.get(o.machine || LOCAL_ID);
      if (m?.status !== 'online') return;
    }
    this.lastStart = { at: Date.now(), key };
    this.brainStarting = true;
    this.emitState();
    this.brain
      .ensure()
      .then(() => (this.brainError = null))
      .catch((err) => {
        this.brainError = err.message;
        log.warn(err.message);
      })
      .finally(() => {
        this.brainStarting = false;
        this.emitState();
      });
  }

  brainLabel() {
    return this.brain.label();
  }

  // --- input ----------------------------------------------------------------

  /** A file for your next message, typed or spoken. */
  attach(meta) {
    if (this.pending.length >= MAX_FILES) throw trError(() => tr('At most {n} files per message.', { n: MAX_FILES }));
    this.pending.push({ id: meta.id, name: meta.name, type: meta.type, size: meta.size });
    this.emitState();
  }

  detach(id) {
    const before = this.pending.length;
    this.pending = this.pending.filter((a) => a.id !== id);
    if (this.pending.length !== before) this.emitState();
  }

  /** What a yes or no may be in: the app's language, the one you speak, and the one Vicar asks in. */
  answerLanguages() {
    const s = this.settings.get();
    return [...new Set([s.language, s.voice?.stt?.language, spokenLanguage(s)])];
  }

  /** Would `say` take this as the answer to a question of Vicar's own that is open now? */
  isAnswer(text) {
    const languages = this.answerLanguages();
    if (this.openNeed() && languages.some((l) => ['yes', 'no'].includes(confirmationAnswer(text, l)))) return true;
    if (this.asking && languages.some((l) => ['yes', 'no', 'instead'].includes(confirmationAnswer(text, l)))) return true;
    if (this.question && picksOption(text, this.question.options)) return true;
    return Boolean(this.held) && languages.some((l) => heldAnswer(text, l));
  }

  /** Something the user said or typed. */
  say(text, { source = 'text' } = {}) {
    const t = String(text ?? '').trim();
    if (!t && !this.pending.length) return;
    this.ultra?.heard(t, { answers: this.question && !this.asking ? { [this.question.text]: t } : null });
    // A pending confirmation takes a spoken yes/no first.
    const pending = this.asking;
    const languages = this.answerLanguages();
    const answer = pending && firstAnswer(languages, (l) => confirmationAnswer(t, l));
    if (answer) {
      this.resolveConfirm(pending.id, answer === 'yes');
      if (answer === 'yes' || answer === 'no') {
        this.addEntry({ role: 'user', text: t, source });
        return;
      }
      // "ok, but …", "no, do …": nothing runs, and the agent gets the whole sentence.
    }
    const need = !pending && this.openNeed();
    const said = need && firstAnswer(languages, (l) => confirmationAnswer(t, l));
    if (said === 'yes' || said === 'no') {
      this.addEntry({ role: 'user', text: t, source });
      this.ultra.answer(need, said === 'yes' ? 0 : 1).catch((err) => log.warn(err.message));
      return;
    }
    this.take(t, source);
  }

  /**
   * The decision about a job that a bare "yes" can only mean: a yes-or-no one,
   * the only one open, and the last thing Vicar said to you.
   */
  openNeed() {
    if (!this.ultra?.enabled || this.question || this.held) return null;
    const open = this.ultra.jobs.open().flatMap((j) => j.needs);
    const last = this.transcript.findLast((e) => e.role !== 'event');
    return open.length === 1 && ['merge', 'tool'].includes(open[0].kind) && last?.need === open[0].id ? open[0].id : null;
  }

  /** Something of Vicar's own for you, without a turn of the agent: shown, and its first line spoken. */
  tell(text, { need = null, spoken = null, urgent = false } = {}) {
    const entry = this.addEntry({ role: 'assistant', text, tools: [], state: 'done', ...(need ? { need } : {}) });
    this.emit('speech.say', { text: spoken ?? (() => headline(text)), unasked: true, urgent });
    return entry;
  }

  /** Your words for the agent; a yes or no to a confirmation is not among them. */
  take(t, source) {
    const languages = this.answerLanguages();
    if (this.held) {
      const choice = firstAnswer(languages, (l) => heldAnswer(t, l));
      if (choice) return this.settleHeld(this.held.id, choice);
      // More to say about it: one message, still waiting for your choice.
      this.held.text = [this.held.text, t].filter(Boolean).join('\n');
      this.held.attachments.push(...this.pending.splice(0));
      this.emitState();
      return;
    }
    const cold = this.coldCache();
    if (cold) {
      this.held = { id: 'h_' + randomToken(6), text: t, source, attachments: this.pending.splice(0), since: cold.expiresAt, tokens: cold.tokens };
      this.emitState();
      this.emit('speech.say', { text: () => tr('My cache is cold. Send it anyway, or start a new session?') });
      return;
    }
    this.enqueue({ text: t, source, attachments: this.pending.splice(0) });
  }

  enqueue({ text, source, attachments }) {
    // Whatever you say next is the answer to what it asked, or more important.
    const { question } = this;
    this.question = null;
    this.queue.push({ kind: 'user', text, source, attachments, at: Date.now(), ...(question ? { question } : {}) });
    if (question) this.emit('question.done', question);
    if (attachments.length || question) this.emitState();
    this.pump();
  }

  /**
   * The orchestrator's prompt cache, when it ran out: the next message makes
   * its agent read the whole conversation again at full price. Null while it
   * is warm, unknown (other agents than Claude Code), or a turn renews it anyway.
   */
  coldCache() {
    if (this.busy || this.queue.length || this.brain.status() === 'working') return null;
    const t = this.brain.thread();
    return t?.cache?.until <= Date.now() && t.context?.used > 20_000 ? { expiresAt: t.cache.until, tokens: t.context.used } : null;
  }

  // --- a question about a task ------------------------------------------------

  /**
   * The agent needs to know something before it can give out a task. Vicar
   * keeps this rare: one question at a time and per turn, and none about an
   * answer you just gave, unless Vicar itself held the task back (`unsent`).
   */
  ask({ text, why, options }, turn) {
    const no = (reason) => ({ ok: false, text: `Not asked: ${reason}` });
    if (!turn) return no('no turn is running.');
    if (turn.asked || this.question) return no('one question to the user is already open. Go on with what does not depend on it.');
    if (turn.item.question && !turn.unsent) return no('the user has just answered one. Take the most sensible reading, give out the task, and say in one sentence what you assumed.');
    turn.asked = true;
    this.question = { id: 'q_' + randomToken(6), text, why, options, request: turn.item.kind === 'user' ? turn.item.text : '', entry: turn.entry.id };
    const choices = () => (options.length ? `${options.slice(0, -1).join(', ')} ${tr('or')} ${options.at(-1)}?` : '');
    this.currentEmit({ type: 'text', delta: text, spoken: () => spokenQuestion(text, choices()) });
    this.currentEmit({ type: 'break' });
    this.emit('question.ask', this.question);
    this.emitState();
    return { ok: true, text: 'Asked. End your turn here: the answer comes as the next message from the user.' };
  }

  /** Your tap on one of the answers; `option` null: it should decide itself. False when that question is no longer open. */
  answerQuestion(id, option) {
    const q = this.question;
    const text = option === null ? tr('Decide yourself') : q?.options[option];
    if (!q || q.id !== id || !text) return false;
    this.ultra?.heard(text, { answers: { [q.text]: text } });
    this.take(text, 'text');
    return true;
  }

  dropQuestion() {
    const q = this.question;
    if (!q) return;
    this.question = null;
    this.emit('question.done', q);
    this.emitState();
  }

  /** Your choice for the message held back: 'send', 'new' (in a new conversation) or 'discard'. */
  settleHeld(id, choice) {
    const held = this.held;
    if (!held || held.id !== id || !['send', 'new', 'discard'].includes(choice)) return;
    if (choice === 'new') return this.newConversation();
    this.held = null;
    if (choice === 'send') this.enqueue(held);
    else this.pending.unshift(...held.attachments); // the files stay in the tray
    this.emitState();
  }

  /**
   * A fleet event the orchestrator should look at and report on. Events that
   * come in while it is busy are reported together; `valid` says whether one
   * still matters when its turn comes (a question answered meanwhile does not).
   * `urgent`: someone waits for an answer, which counts in quiet hours.
   * `said()`: what is spoken in place of the orchestrator's report, which is then only shown.
   * `session`: the one it is about, which may get its next task in that turn.
   * `job`: a job of Ultra it is about. It gets a turn of its own, since that turn may act for the job.
   * `from`: in place of a session, whose words it is or which places it is about (scope.js).
   * `quiet`: its answer is not spoken and no phone rings. `settled(ok)`: whether the agent got to see it.
   */
  notify(text, { valid = null, label = null, urgent = false, said = null, session = null, from = null, job = null, quiet = false, settled = null } = {}) {
    const part = { text, valid, label, urgent, said, session, from, job, quiet, settled };
    const last = this.queue.at(-1);
    if (last?.kind === 'event' && last.parts[0].job === job) last.parts.push(part);
    else this.queue.push({ kind: 'event', parts: [part] });
    this.pump();
  }

  /** Its agent cannot be told now; it hears of it with its next turn. */
  tellLater(parts) {
    this.unheard.push(...parts.map((p) => ({ at: Date.now(), ...p })));
    this.unheard = this.unheard.slice(-MAX_UNHEARD);
  }

  /** What it was not told, as far as it still matters. */
  takeUnheard() {
    return this.unheard.splice(0).filter((p) => !p.valid || p.valid());
  }

  cancel() {
    this.dropQuestion();
    if (this.held) this.settleHeld(this.held.id, 'discard');
    this.queue = this.queue.filter((q) => q.kind !== 'user');
    this.current?.abort.abort();
    for (const c of this.confirmLine.splice(0)) c.resolve(false);
    if (this.asking) this.resolveConfirm(this.asking.id, false);
  }

  /** A message held back goes into the new conversation. */
  newConversation() {
    const { held, question } = this;
    this.held = null;
    this.cancel();
    if (held && question) held.question = question;
    this.memory?.conversationEnded?.();
    const closed = this.brain.reset().catch(() => {});
    this.lastContext = null;
    this.addEntry({ role: 'system', text: tr('New conversation') });
    this.emitState();
    // Only once the old agent is gone, or it would be picked up again.
    if (held) closed.then(() => {
      this.question ??= held.question ?? null;
      this.enqueue(held);
    });
  }

  /**
   * Whether the orchestrator can report events now. When its agent cannot
   * start (not installed, signed out), plain notices take over.
   */
  canReport() {
    if (this.limited) return false;
    return Boolean(this.brain.state) || this.brainStarting || !this.brainError;
  }

  /** Its agent stopped at a usage limit a short while ago. An answer to you ends that at once. */
  get limited() {
    return Date.now() < (this.limitedUntil ?? 0);
  }

  async pump() {
    if (this.busy) return;
    let item = this.queue.shift();
    // Events that no longer matter are dropped before they cost a turn.
    while (item?.kind === 'event') {
      const parts = item.parts.filter((p) => !p.valid || p.valid());
      for (const p of item.parts) if (!parts.includes(p)) p.settled?.(false);
      item.parts = parts;
      item.job = parts[0]?.job ?? null;
      item.quiet = parts.length > 0 && parts.every((p) => p.quiet);
      item.text = parts.map((p) => p.text).join('\n');
      // What you see of it in the conversation: one line per event.
      item.label = parts.map((p) => p.label ?? p.text.replace(/^\[Vicar event\]\s*/gm, '')).join('\n');
      item.urgent = parts.some((p) => p.urgent);
      item.said = parts.length && parts.every((p) => p.said) ? () => parts.map((p) => p.said()).join(' ') : null;
      item.sessions = parts.map((p) => p.session).filter(Boolean);
      item.parts = parts;
      if (item.text) break;
      item = this.queue.shift();
    }
    if (!item) return;
    // At its usage limit: events are shown, not sent, and jobs wait for another time.
    if (this.limited && item.kind !== 'user') {
      // What belongs to a job comes again later.
      if (item.job) for (const p of item.parts) p.settled?.(false);
      else {
        this.addEntry({ role: 'event', text: item.label });
        this.tellLater(item.parts ?? []);
      }
      if (this.queue.length) setImmediate(() => this.pump());
      return;
    }
    this.busy = true;
    this.emitState();
    try {
      await this.runTurn(item);
    } finally {
      this.busy = false;
      this.emitState();
      if (this.queue.length) setImmediate(() => this.pump());
    }
  }

  // --- a single turn --------------------------------------------------------

  buildContent(item, files = '') {
    if (this.brain.turnCount() === 0) this.lastContext = null;
    const ctx = fleetContext(this.fleet, this.usage, this.overlap, this.ultra);
    const full = !this.lastContext || this.brain.turnCount() % FULL_CONTEXT_TURNS === 0;
    const context = ctx === this.lastContext ? null : full ? ctx : contextChanges(this.lastContext, ctx);
    this.lastContext = ctx;
    const memoryBlock = this.memory?.contextBlock?.(item.text, { fresh: this.brain.turnCount() === 0 }) ?? null;
    const text = files ? `${item.text || '(no text, only the files below)'}\n\n${files}` : item.text;
    let content = userTurn({ text, context, kind: item.kind, question: item.question, fresh: this.brain.turnCount() === 0 });
    // Of the notes only titles, and only when your own words touch them.
    const hint = item.kind === 'user' && this.settings.get().memory?.enabled !== false ? this.notes?.hint(item.text ?? '', { fresh: this.brain.turnCount() === 0 }) : null;
    if (hint) content = `${hint}\n\n${content}`;
    if (memoryBlock) content = `${memoryBlock}\n\n${content}`;
    // Said anew whenever it may have got lost: the instructions themselves never change.
    const on = Boolean(this.ultra?.enabled);
    if (on ? full || item.job || this.toldUltra !== true : this.toldUltra === true || (this.toldUltra === null && this.ultra?.jobs.items.length)) content = `[Vicar] Ultra is ${on ? 'on' : 'off'}.\n\n${content}`;
    this.toldUltra = on;
    return content;
  }

  async runTurn(item) {
    if (item.kind === 'user') this.addEntry({ role: 'user', text: item.text, source: item.source, ...(item.attachments?.length ? { attachments: item.attachments } : {}) });
    else this.addEntry({ role: 'event', text: item.label ?? item.text.replace(/^\[Vicar event\]\s*/gm, '') });
    const entry = this.addEntry({ role: 'assistant', text: '', tools: [], state: 'streaming' });
    const abort = new AbortController();
    this.current = { entry, abort, item };
    // Without this nothing of the turn is spoken.
    if (!item.quiet) this.emit('speech.start', { id: entry.id, unasked: item.kind === 'event', urgent: Boolean(item.urgent), said: item.said ?? null });
    const started = Date.now();

    let between = false; // one message is complete, the next one not begun
    const emit = (ev) => {
      if (ev.type === 'text') {
        // Below details, the next message is a paragraph of its own.
        const apart = (between || ev.spoken) && entry.text && !/\s$/.test(entry.text) && !/^\s/.test(ev.delta);
        const gap = !apart ? '' : entry.text.includes('\n') ? '\n\n' : ' ';
        between = false;
        const delta = gap + ev.delta;
        entry.text += delta;
        this.emit('transcript.delta', { id: entry.id, delta });
        // `spoken`: a text of Vicar's own, said in the language it speaks.
        this.emit('speech.delta', { id: entry.id, delta: ev.spoken ? () => gap + ev.spoken() : delta });
      } else if (ev.type === 'break') {
        between = true;
        this.emit('speech.flush', { id: entry.id });
      } else if (ev.type === 'tool_start') {
        const tool = { id: ev.id, name: ev.name, input: ev.input, state: 'running' };
        entry.tools.push(tool);
        this.emit('transcript.tool', { id: entry.id, tool });
      } else if (ev.type === 'tool_end') {
        const tool = entry.tools.find((t) => t.id === ev.id);
        if (tool) {
          tool.state = ev.ok ? 'ok' : 'error';
          tool.result = ev.text.slice(0, 600);
          this.emit('transcript.tool', { id: entry.id, tool });
        }
      }
    };
    this.currentEmit = emit;

    let error = null;
    // Not in a turn for a job: that one may act for it, and is not spoken.
    const late = item.job ? [] : this.takeUnheard();
    // Words of these agents are in the turn too: it is not about one thread alone.
    if (item.kind === 'event') {
      item.sessions = [...(item.sessions ?? []), ...late.map((p) => p.session).filter(Boolean)];
      const about = [...(item.parts ?? []), ...late].map(aboutOf);
      item.about = this.ultra?.scope?.begin(about) ?? about;
    }
    try {
      this.brainStarting = !this.brain.state;
      if (this.brainStarting) this.emitState();
      // First of all: a fresh agent needs the whole snapshot.
      await stoppable(this.brain.ensure(), abort.signal);
      const files = await stoppable(this.placeFiles(item), abort.signal);
      const content = withLate(late, this.buildContent(item, files));
      await this.brain.turn({ content, emit, signal: abort.signal });
      this.brainError = null;
      this.limitedUntil = 0;
      entry.state = abort.signal.aborted ? 'cancelled' : 'done';
    } catch (err) {
      error = err;
      this.lastContext = null; // it may not have got this one
      if (this.toldUltra !== null) this.toldUltra = true; // nor what was said about Ultra
      // What belongs to a job comes again by itself.
      this.tellLater([...late, ...(item.kind === 'event' && !item.job ? (item.parts ?? []) : [])]);
      entry.state = abort.signal.aborted ? 'cancelled' : 'error';
      if (!abort.signal.aborted) {
        log.warn(err.message);
        entry.error = err.message;
        if (err.code === 'limited') this.limitedUntil = Date.now() + LIMIT_PAUSE_MS;
        if (!this.brain.state) this.brainError = err.message;
      }
    } finally {
      this.brainStarting = false;
      this.current = null;
      this.currentEmit = null;
    }
    this.scheduleSave();
    this.history?.said(entry);
    this.emit('transcript.done', { id: entry.id, state: entry.state, error: entry.error ?? null, text: entry.text, kind: item.kind, ...(item.quiet ? { quiet: true } : {}) });
    // Stopped by you counts as seen: what it was about goes to you then.
    for (const p of item.parts ?? []) p.settled?.(entry.state !== 'error');
    this.emit('speech.end', { id: entry.id, cancelled: entry.state === 'cancelled' });
    if (error && entry.state === 'error' && !item.quiet) {
      this.emit('speech.say', { text: () => `${tr('Something went wrong.')} ${shortError(error.translate?.() ?? error.message)}` });
    }
    this.memory?.observeTurn?.({
      kind: item.kind,
      text: item.text,
      reply: entry.text,
      tools: entry.tools.map((t) => ({ name: t.name, ok: t.state === 'ok', input: t.input, result: t.result })),
      error: entry.error ?? null,
      ms: Date.now() - started,
    });
  }

  // --- plans ------------------------------------------------------------------

  /** Run a plan's command (plans.js). What worked is shown without a model call; the rest the orchestrator hears of. */
  async runPlan(plan) {
    const { do: tool, text, args } = plan.run;
    if (tool === 'say') {
      this.addEntry({ role: 'assistant', text, tools: [], state: 'done' });
      this.emit('speech.say', { text, unasked: true });
      this.emit('reminder', { plan, text });
      return { ok: true, text: '' };
    }
    if (tool === 'wake') {
      this.notify(`[Vicar event] You planned this for now: ${text}`, { label: tr('Planned for now: {what}', { what: text }), from: plan.from ?? null });
      if (!this.canReport()) this.emit('reminder', { plan, text });
      return { ok: true, text: '' };
    }
    let session = null;
    const scope = this.ultra?.enabled ? this.ultra.scope : null;
    // Planned without asking you: that holds only while Ultra is on.
    if (plan.follow && !scope) return { ok: false, text: 'Not done: it was planned without asking the user, and Ultra is off now.' };
    // Looked at again: folders, links, modes and "hands off" may have changed since.
    if (plan.follow && !(await scope.follows(tool, args, [plan.from], { planned: true }).catch(() => null))) return { ok: false, text: 'Not done: it was planned without asking the user, and what it is about is no longer plainly part of what they asked for. Ask them.' };
    const res = await this.runner.run(tool, args, { turnKind: 'plan', approved: true, follow: plan.follow, onStarted: (id) => (session = id) });
    // "NOT sent": a cold cache or an unclear task; the agent has nothing to do.
    if (!res.ok || res.sent === false) return { ok: false, text: res.text, session };
    const places = scope?.placesOf(tool, args) ?? [];
    if (plan.from?.by === 'user') scope?.opened(scope.givenOut(tool, args)); // what you asked for begins now
    const what = tr('Planned for now: {what}', { what: `${tr(tool)}: ${plan.what.slice(0, 200)}` });
    if (tool === 'run_command') this.notify(`[Vicar event] A command you planned runs now: ${plan.what.slice(0, 300)}\n${quoted(res.text.slice(-1500))}\nTell the user how it went.`, { label: what, from: { places } });
    else this.addEntry({ role: 'event', text: what });
    return { ok: true, text: res.text, session };
  }

  /** A plan did not work, or never got to run. */
  planTrouble(plan, text) {
    this.notify(`[Vicar event] Your plan "${plan.command}: ${plan.what.slice(0, 300)}"${plan.who ? ` (${plan.who})` : ''} did not work out:\n${quoted(text.slice(0, 1500))}\nTell the user and suggest what to do.`, {
      from: { places: this.ultra?.scope?.placesOf(plan.run.do, plan.run.args) ?? [] },
      label: tr('A plan did not work out: {what}', { what: `${plan.what.slice(0, 120)}. ${text.slice(0, 300)}` }),
    });
  }

  // --- its tools ----------------------------------------------------------------

  /** A tool call of the agent, from its host. `turn` there is the one it was made in. */
  onTool({ name, args, turn }) {
    // One that an earlier turn left running does not get the rights of the message you sent since.
    const live = this.current && this.brain.isTurn(turn) ? this.current : null;
    if (name === 'ask_user') return this.askUser(args, live);
    if (name === 'card') {
      this.tasks.setBrief(String(args?.task ?? ''), (Array.isArray(args?.points) ? args.points : []).map(String).join(' | '));
      return { ok: true, text: 'Shown.' };
    }
    return this.runToolForTurn(live, name, args);
  }

  askUser(args, turn) {
    const line = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
    const question = { text: line(args?.question), why: line(args?.why), options: [...new Set((Array.isArray(args?.options) ? args.options : []).map(line).filter(Boolean))] };
    const wrong = askProblem(question);
    if (wrong) return { ok: false, text: `Not asked: ${wrong}` };
    // About a job it waits for as long as it takes; also when the id was forgotten.
    const job = turn?.item.job ?? (turn && args?.job);
    return job && this.ultra?.enabled ? this.ultra.ask(String(job), question) : this.ask(question, turn);
  }

  /** Tool calls from the agent belong to the turn they were made in. */
  async runToolForTurn(turn, name, args) {
    if (turn?.asked && GIVES_WORK.has(name)) return { ok: false, text: 'Not done: you asked the user a question in this turn. End it, and go on when they have answered.' };
    const emit = (turn && this.currentEmit) ?? (() => {});
    const id = 't_' + randomToken(6);
    emit({ type: 'tool_start', id, name, input: args });
    let seen = null;
    const res = await this.runner.run(name, args, { turnKind: turn?.item.kind, turnAt: turn?.item.at, turnText: turn?.item.kind === 'user' ? turn.item.text : '', sessions: turn?.item.sessions, about: turn?.item.about, job: turn?.item.job, signal: turn?.abort.signal, onSeen: (end) => (seen = end) });
    emit({ type: 'tool_end', id, name, ok: res.ok, text: res.text });
    if (turn && res.sent === false) turn.unsent = true;
    // It has seen how that turn ended: a "finished" event about it can go.
    if (res.ok && seen) {
      this.seenEnds.add(seen);
      if (this.seenEnds.size > MAX_SEEN) this.seenEnds.delete(this.seenEnds.values().next().value);
    }
    return res;
  }

  // --- confirmations --------------------------------------------------------

  /**
   * `spoken()`: { title, detail } built anew, for the language Vicar speaks.
   * Only the title is said; the detail (a command, a prompt) is on the screen.
   * One at a time, so that a yes is never taken for another one.
   */
  requestConfirm({ title, detail, spoken = () => ({ title, detail }) }) {
    const unasked = this.current?.item?.kind === 'event';
    return new Promise((resolve) => {
      this.confirmLine.push({ title, detail, spoken, unasked, resolve });
      if (!this.asking) this.nextConfirm();
    });
  }

  nextConfirm() {
    const c = this.confirmLine.shift();
    if (!c) return;
    const id = 'c_' + randomToken(6);
    const { title, detail, spoken, unasked, resolve } = c;
    const timer = setTimeout(() => this.resolveConfirm(id, null), CONFIRM_TIMEOUT_MS);
    this.asking = { id, title, detail, resolve, timer };
    this.emit('confirm.request', { id, title, detail });
    this.emit('speech.say', {
      text: () => {
        const s = spoken();
        const title = spokenLine(s.title, MAX_TITLE);
        return s.detail ? tr('{title}? Details are on the screen. Say yes or no.', { title }) : tr('{title}? Say yes or no.', { title });
      },
      unasked,
      urgent: true,
    });
  }

  resolveConfirm(id, approved) {
    const c = this.asking;
    if (!c || c.id !== id) return;
    clearTimeout(c.timer);
    this.asking = null;
    c.resolve(approved === null ? null : Boolean(approved)); // null: no answer in time
    this.emit('confirm.done', { id, approved: Boolean(approved) });
    if (!this.asking) this.nextConfirm();
  }

  /**
   * Copy the files of a message into the agent's own folder (it reads them
   * there without asking) and say where they are and how to pass them on.
   */
  async placeFiles(item) {
    const files = item.attachments ?? [];
    if (!files.length || !this.attachments) return '';
    const ids = files.map((a) => a.id);
    try {
      const st = await this.brain.ensure();
      const placed = await this.attachments.deliver(ids, { machine: st.machine, dir: st.dir });
      return [
        '[Vicar] The user attached these files (open them to see what they show):',
        ...placed.map((p) => `- ${p.name} (attachment ${p.id}): ${p.path}`),
        'To give one to an agent, pass its attachment id in attachments.',
      ].join('\n');
    } catch (err) {
      log.warn(`attachments for the orchestrator: ${err.message}`);
      return [
        `[Vicar] The user attached ${files.map((f) => f.name).join(', ')}, but Vicar could not copy them to you (${err.message}).`,
        `You can still give them to an agent, with these ids in attachments: ${ids.join(', ')}`,
      ].join('\n');
    }
  }

  // --- transcript & state ---------------------------------------------------

  loadTranscript() {
    if (!this.file) return [];
    try {
      const saved = readKept(this.file, [], Array.isArray);
      if (!Array.isArray(saved)) return [];
      // An answer the restart cut off is not coming any more.
      return saved
        .filter((e) => e?.id && e.role)
        .slice(-TRANSCRIPT_MAX)
        .map((e) => (e.state === 'streaming' ? { ...e, state: 'cancelled' } : e));
    } catch (err) {
      log.warn(err.message);
      return [];
    }
  }

  saveTranscript() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.file) return;
    try {
      writeFileAtomic(this.file, JSON.stringify(this.transcript));
    } catch (err) {
      log.warn(`saving the conversation failed: ${err.message}`);
    }
  }

  /** Soon, and once for several changes in a row. */
  scheduleSave() {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.saveTranscript(), SAVE_MS);
    this.saveTimer.unref?.();
  }

  addEntry(partial) {
    const entry = { id: 'e_' + randomToken(6), ts: Date.now(), ...partial };
    this.transcript.push(entry);
    if (this.transcript.length > TRANSCRIPT_MAX) this.transcript.splice(0, this.transcript.length - TRANSCRIPT_MAX);
    this.scheduleSave();
    // An answer is complete only at the end of its turn.
    if (entry.state !== 'streaming') this.history?.said(entry);
    this.emit('transcript.add', entry);
    return entry;
  }

  emitState() {
    this.emit('state', this.publicState());
  }

  publicState() {
    return {
      busy: this.busy,
      queued: this.queue.length,
      brain: this.brainLabel(),
      brainError: this.brain.state ? null : this.brainError,
      brainStarting: this.brainStarting,
      brainSession: this.brain.sessionId(),
      brainKind: this.brain.state?.kind ?? null,
      confirms: this.asking ? [{ id: this.asking.id, title: this.asking.title, detail: this.asking.detail }] : [],
      attachments: this.pending,
      question: this.question && { id: this.question.id, text: this.question.text, why: this.question.why, options: this.question.options },
      held: this.held && { id: this.held.id, text: this.held.text, files: this.held.attachments.length, since: this.held.since, tokens: this.held.tokens },
    };
  }
}

/** What is wrong with a question to the user, or null. It is heard, so it has to be short. */
function askProblem({ text, why, options }) {
  if (!text) return 'there is no question.';
  if (!why) return 'say in why what depends on the answer. If nothing important does, decide it yourself and tell the user what you assumed.';
  if (text.length > 300 || why.length > 200) return 'too long. One short question of at most 300 characters, and why of at most 200.';
  if (options.length === 1 || options.length > 4 || options.some((o) => o.length > 80)) return 'give two to four options of at most 80 characters each, or none.';
  return null;
}

/** `promise`, or an error as soon as the user stops the turn. */
function stoppable(promise, signal) {
  promise.catch(() => {}); // it may still fail after that
  return new Promise((resolve, reject) => {
    const stop = () => reject(new Error('stopped'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

function shortError(msg) {
  const first = String(msg).split(/[.\n]/)[0];
  return first.length > 120 ? first.slice(0, 120) : first;
}
