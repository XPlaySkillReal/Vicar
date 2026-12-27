// The conversation loop: queues what the user says (and fleet events), hands
// one message at a time to the orchestrator agent in herdr (brain.js), streams
// what it says to the UI and the voice, and handles confirmations for risky
// commands. Where Claude Code is not available for the memory review
// (memory/reflect.js), the same agent does it as a quiet "maintenance" message.

import { EventEmitter } from 'node:events';
import { HerdrBrain } from './brain.js';
import { ToolBridge } from './bridge.js';
import { parseCli, runCli } from './cli.js';
import { LocalHost, RemoteHost, SharedHost } from './hosts.js';
import { ToolRunner, contextChanges, fleetContext } from './tools.js';
import { quoted, userTurn } from './prompt.js';
import { Audit } from './audit.js';
import { confirmationAnswer, heldAnswer, picksOption } from './confirm.js';
import { LOCAL_ID } from '../herdr/fleet.js';
import { readKept, writeFileAtomic } from '../config.js';
import { randomToken } from '../crypto.js';
import { logger } from '../log.js';
import { spokenLanguage } from '../voice/tts.js';
import { tr, trError } from '../../web/js/i18n.js';
import { MAX_FILES } from '../attachments.js';

const log = logger('orchestrator');
const TRANSCRIPT_MAX = 200;
const SAVE_MS = 1000;
const CONFIRM_TIMEOUT_MS = 90 * 1000;
const FULL_CONTEXT_TURNS = 30; // a long conversation gets compacted: the whole snapshot again
const MAX_ALOUD = 160; // characters of what a confirmation is about
const RETRY_START_MS = 30 * 1000;
const LIMIT_PAUSE_MS = 20 * 60 * 1000; // after "usage limit reached", how long events do not go to its agent

// What waits for your answer once it has asked you something.
const GIVES_WORK = new Set(['send_prompt', 'send_later', 'start_agent', 'run_command', 'answer_session', 'plan']);

/** "t_ab12 **Done** | tests pass" -> the task's id and its points. */
const splitCard = (card) => {
  const [, id, text] = /^\s*(\S+)\s*([\s\S]*)$/.exec(card) ?? [];
  return [id, text];
};

const firstAnswer = (languages, read) => languages.map(read).find((a) => a != null) ?? null;

export class Orchestrator extends EventEmitter {
  constructor({ settings, fleet, tasks, memory = null, questions = null, usage = null, attachments = null, souffleur = null, cache = null, later = null, plans = null, notes = null, worktrees = null, overlap = null, history = null, file = null, audit = null }) {
    super();
    this.settings = settings;
    this.fleet = fleet;
    this.tasks = tasks;
    this.memory = memory;
    this.questions = questions;
    this.usage = usage;
    this.attachments = attachments;
    this.cache = cache;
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
      questions,
      usage,
      attachments,
      souffleur,
      cache,
      later,
      plans,
      notes,
      worktrees,
      history,
      audit: this.audit,
      hostFor: (m) => this.hostFor(m),
      confirm: (ask) => this.requestConfirm(ask),
    });
    this.bridge = new ToolBridge({ cli: (argv, stdin, turn) => this.runCliCommand(argv, stdin, turn) });
    this.localHost = new LocalHost();
    this.sharedHost = new SharedHost();
    this.remoteHosts = new Map();
    this.brain = new HerdrBrain({ settings, fleet, bridge: this.bridge, hostFor: (m) => this.brainHostFor(m) });
    this.brainWaiting = false; // stopped at a question in its own terminal
    this.brain.onBlocked = (waiting) => {
      this.brainWaiting = waiting;
      this.emitState();
      this.emit('brain-waiting', waiting);
    };
    // The orchestrator's own pane is not one of "your sessions".
    fleet.setHidden((machineId, paneId) => this.brain.isOwnPane(machineId, paneId));
    this.brainError = null;
    this.brainStarting = false;
    this.lastStart = { at: 0, key: '' };
    this.queue = [];
    this.busy = false;
    this.holding = false; // Vicar itself uses the agent's pane (reading its usage view)
    this.current = null; // { entry, abort, item }
    this.currentEmit = null;
    this.job = null; // background job waiting for `vicar submit`
    this.file = file; // the conversation, kept over a restart
    this.transcript = this.loadTranscript();
    this.asking = null; // the confirmation you are asked for now
    this.confirmLine = []; // asked after it
    this.lastContext = null;
    this.looked = new Map(); // session id -> when the agent last read or waited on it
  }

  /** When the orchestrator itself last read (or waited on) a session. */
  lookedAt(sessionId) {
    return this.looked.get(sessionId) ?? 0;
  }

  async start() {
    await this.bridge.httpPort();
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
    for (const h of this.remoteHosts.values()) h.release();
    this.bridge.stop();
  }

  // --- the orchestrator agent -------------------------------------------------

  hostFor(machine) {
    if (machine.id === LOCAL_ID) return this.localHost;
    if (machine.def.kind === 'remote') return this.sharedHost;
    if (machine.def.kind !== 'ssh') {
      throw trError(() => tr("The orchestrator can run on this computer or on a machine connected with Vicar's built-in SSH. {machine} uses system ssh.", { machine: machine.label }));
    }
    let h = this.remoteHosts.get(machine.id);
    if (!h || h.machine !== machine) {
      h?.release();
      h = new RemoteHost(machine, this.bridge);
      this.remoteHosts.set(machine.id, h);
    }
    return h;
  }

  /** The host the orchestrator is set to run on, whether its agent runs or not. */
  host() {
    const id = this.settings.get().orchestrator.machine || LOCAL_ID;
    if (id === LOCAL_ID) return this.localHost;
    const machine = this.fleet.get(id);
    if (!machine) throw trError(() => tr('The machine chosen for the orchestrator is gone. Pick another one in Settings → Orchestrator.'));
    return this.brainHostFor(machine);
  }

  /** Like hostFor, for the orchestrator's own agent: not every machine can carry it. */
  brainHostFor(machine) {
    if (machine.def?.kind === 'remote') throw trError(() => tr('The orchestrator cannot run on {machine}: agents for it run on this computer. Pick this computer in Settings → Orchestrator.', { machine: machine.label }));
    return this.hostFor(machine);
  }

  /** Start or adopt the agent; quietly retried while its machine is not online yet. */
  startBrain({ force = false } = {}) {
    const o = this.settings.get().orchestrator;
    const key = JSON.stringify([o.machine, o.agent, o.args, o.models, o.language]);
    if (!force) {
      // After its machine's connection came back, its `vicar` command has to be set up again.
      const cutOff = this.brain.cutOff();
      if (this.brainStarting || (!cutOff && (this.brain.state || this.busy))) return;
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
    if (this.asking && languages.some((l) => ['yes', 'no', 'instead'].includes(confirmationAnswer(text, l)))) return true;
    if (this.question && picksOption(text, this.question.options)) return true;
    return Boolean(this.held) && languages.some((l) => heldAnswer(text, l));
  }

  /** Something the user said or typed. */
  say(text, { source = 'text' } = {}) {
    const t = String(text ?? '').trim();
    if (!t && !this.pending.length) return;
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
    this.take(t, source);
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
    // The user comes first: stop a background job.
    if (this.current?.item.kind === 'maintenance') this.current.abort.abort();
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
    const c = this.cache?.get(this.brain.sessionId());
    return c && c.expiresAt <= Date.now() ? c : null;
  }

  // --- a question about a task ------------------------------------------------

  /**
   * The agent needs to know something before it can give out a task. Vicar
   * keeps this rare: one question at a time and per turn, and none about an
   * answer you just gave, unless Vicar itself held the task back (`unsent`).
   */
  ask({ text, why, options }, turn) {
    const no = (reason) => ({ ok: false, text: `Not asked: ${reason}` });
    if (turn?.item.kind === 'maintenance') return no('this is a maintenance message.');
    if (!turn) return no('no turn is running. Use say.');
    if (turn.asked || this.question) return no('one question to the user is already open. Go on with what does not depend on it.');
    if (turn.item.question && !turn.unsent) return no('the user has just answered one. Take the most sensible reading, give out the task, and say in one sentence what you assumed.');
    turn.asked = true;
    this.question = { id: 'q_' + randomToken(6), text, why, options, request: turn.item.kind === 'user' ? turn.item.text : '', entry: turn.entry.id };
    const choices = () => (options.length ? ` ${options.slice(0, -1).join(', ')} ${tr('or')} ${options.at(-1)}?` : '');
    this.currentEmit({ type: 'text', delta: text, spoken: () => text + choices() });
    this.currentEmit({ type: 'break' });
    this.brain.markSaid();
    this.emit('question.ask', this.question);
    this.emitState();
    return { ok: true, text: 'Asked. End your turn here: the answer comes as the next message from the user.' };
  }

  /** Your tap on one of the answers; `option` null: it should decide itself. False when that question is no longer open. */
  answerQuestion(id, option) {
    const q = this.question;
    const text = option === null ? tr('Decide yourself') : q?.options[option];
    if (!q || q.id !== id || !text) return false;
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
   * `session`: the one it is about, which may get its next task in that turn.
   */
  notify(text, { valid = null, label = null, urgent = false, session = null } = {}) {
    const part = { text, valid, label, urgent, session };
    const last = this.queue.at(-1);
    if (last?.kind === 'event') last.parts.push(part);
    else this.queue.push({ kind: 'event', parts: [part] });
    this.pump();
  }

  /**
   * A background job for the agent (memory reflection). It answers with
   * `vicar submit`; resolves with the parsed JSON, or null.
   */
  reflect({ system, prompt, schema }) {
    return new Promise((resolve) => {
      this.queue.push({ kind: 'maintenance', text: prompt, job: { system, prompt, schema }, resolve });
      this.pump();
    });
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

  /** Read the usage limits of the orchestrator's own agent, between turns. */
  async checkUsage(usage) {
    const st = this.brain.state;
    const sessionId = this.brain.sessionId();
    if (!st || !sessionId) throw trError(() => tr('The orchestrator is not running yet.'));
    if (this.busy || this.holding) throw trError(() => tr('Vicar is answering right now. Try again in a moment.'));
    const machine = this.fleet.get(st.machineId);
    if (!machine || machine.status !== 'online') throw trError(() => tr('That machine is not connected.'));
    this.holding = true;
    try {
      const session = { id: sessionId, machineId: machine.id, machine: machine.label, agent: st.kind, status: 'idle' };
      return await usage.check({ machine, paneId: st.paneId, session });
    } finally {
      this.holding = false;
      if (this.queue.length) setImmediate(() => this.pump());
    }
  }

  async pump() {
    if (this.busy || this.holding) return;
    let item = this.queue.shift();
    // Events that no longer matter are dropped before they cost a turn.
    while (item?.kind === 'event') {
      const parts = item.parts.filter((p) => !p.valid || p.valid());
      item.text = parts.map((p) => p.text).join('\n');
      // What you see of it in the conversation: one line per event.
      item.label = parts.map((p) => p.label ?? p.text.replace(/^\[Vicar event\]\s*/gm, '')).join('\n');
      item.urgent = parts.some((p) => p.urgent);
      item.sessions = parts.map((p) => p.session).filter(Boolean);
      if (item.text) break;
      item = this.queue.shift();
    }
    if (!item) return;
    // At its usage limit: events are shown, not sent, and jobs wait for another time.
    if (this.limited && item.kind !== 'user') {
      if (item.kind === 'event') this.addEntry({ role: 'event', text: item.label });
      else item.resolve?.(null);
      if (this.queue.length) setImmediate(() => this.pump());
      return;
    }
    this.busy = true;
    this.emitState();
    try {
      if (item.kind === 'maintenance') await this.runJob(item);
      else await this.runTurn(item);
    } finally {
      this.busy = false;
      this.emitState();
      if (this.queue.length) setImmediate(() => this.pump());
    }
  }

  // --- a single turn --------------------------------------------------------

  buildContent(item, files = '') {
    if (this.brain.turnCount() === 0) this.lastContext = null;
    const ctx = fleetContext(this.fleet, this.questions, this.usage, this.overlap);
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
    return content;
  }

  async runTurn(item) {
    if (item.kind === 'user') this.addEntry({ role: 'user', text: item.text, source: item.source, ...(item.attachments?.length ? { attachments: item.attachments } : {}) });
    else this.addEntry({ role: 'event', text: item.label ?? item.text.replace(/^\[Vicar event\]\s*/gm, '') });
    const entry = this.addEntry({ role: 'assistant', text: '', tools: [], state: 'streaming' });
    const abort = new AbortController();
    this.current = { entry, abort, item };
    this.emit('speech.start', { id: entry.id, unasked: item.kind === 'event', urgent: Boolean(item.urgent) });
    const started = Date.now();

    const emit = (ev) => {
      if (ev.type === 'text') {
        const gap = entry.text && !/\s$/.test(entry.text) && !/^\s/.test(ev.delta) ? ' ' : '';
        const delta = gap + ev.delta;
        entry.text += delta;
        this.emit('transcript.delta', { id: entry.id, delta });
        // `spoken`: a text of Vicar's own, said in the language it speaks.
        this.emit('speech.delta', { id: entry.id, delta: ev.spoken ? () => gap + ev.spoken() : delta });
      } else if (ev.type === 'break') {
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
    try {
      this.brainStarting = !this.brain.state;
      if (this.brainStarting) this.emitState();
      // First of all: a fresh agent needs the whole snapshot.
      await stoppable(this.brain.ensure(), abort.signal);
      const files = await stoppable(this.placeFiles(item), abort.signal);
      const content = this.buildContent(item, files);
      await this.brain.turn({ content, emit, signal: abort.signal, turn: this.current });
      this.brainError = null;
      this.limitedUntil = 0;
      entry.state = 'done';
    } catch (err) {
      error = err;
      this.lastContext = null; // it may not have got this one
      entry.state = abort.signal.aborted ? 'cancelled' : 'error';
      if (!abort.signal.aborted) {
        log.warn(err.message);
        entry.error = err.message;
        if (err.code === 'limited') this.limitedUntil = Date.now() + LIMIT_PAUSE_MS;
        if (!this.brain.state) this.brainError = err.message;
      }
    } finally {
      this.brainStarting = false;
      this.brainWaiting = false;
      this.current = null;
      this.currentEmit = null;
    }
    this.scheduleSave();
    this.history?.said(entry);
    this.emit('transcript.done', { id: entry.id, state: entry.state, error: entry.error ?? null, text: entry.text, kind: item.kind });
    this.emit('speech.end', { id: entry.id, cancelled: entry.state === 'cancelled' });
    if (error && entry.state === 'error') {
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

  /** A quiet background message: no transcript, no voice, the answer comes via `vicar submit`. */
  async runJob(item) {
    const abort = new AbortController();
    this.current = { entry: null, abort, item };
    this.job = { result: null };
    try {
      const { cli } = await this.brain.ensure();
      const { system, prompt, schema } = item.job;
      const content = [
        '[Vicar maintenance] Not from the user, and nothing to say: do not run say.',
        system,
        prompt,
        `Answer only by running this, with your JSON (matching the schema below) in place of the dots:\n${cli} submit - <<'EOF'\n...\nEOF`,
        `Schema: ${JSON.stringify(schema)}`,
      ].join('\n\n');
      await this.brain.turn({ content, emit: () => {}, signal: abort.signal, quiet: true, turn: this.current });
    } catch (err) {
      log.info(`background job skipped: ${err.message}`);
    } finally {
      const result = this.job?.result ?? null;
      this.job = null;
      this.current = null;
      item.resolve(result);
    }
  }

  // --- plans ------------------------------------------------------------------

  /** Run a plan's command (plans.js). What worked is shown without a model call; the rest the orchestrator hears of. */
  async runPlan(plan) {
    const { command, tool, args } = parseCli(plan.argv, plan.stdin);
    if (command === 'say') {
      this.addEntry({ role: 'assistant', text: args.text, tools: [], state: 'done' });
      this.emit('speech.say', { text: args.text, unasked: true });
      this.emit('reminder', { plan, text: args.text });
      return { ok: true, text: '' };
    }
    if (command === 'wake') {
      this.notify(`[Vicar event] You planned this for now: ${args.text}`, { label: tr('Planned for now: {what}', { what: args.text }) });
      if (!this.canReport()) this.emit('reminder', { plan, text: args.text });
      return { ok: true, text: '' };
    }
    let session = null;
    const res = await this.runner.run(tool, args, {
      turnKind: 'plan',
      approved: true,
      onStarted: (id) => (session = id),
      // At a sign-in or another startup dialog: the task goes out after it.
      onBlocked: (id) => args.prompt && this.runner.ctx.later?.add(id, args.prompt, { task: true }),
    });
    // "NOT sent": a cold cache or an unclear task; the agent has nothing to do.
    if (!res.ok || res.sent === false) return { ok: false, text: res.text, session };
    const what = tr('Planned for now: {what}', { what: `${plan.command}: ${plan.what.slice(0, 200)}` });
    if (command === 'run') this.notify(`[Vicar event] A command you planned runs now: ${plan.what.slice(0, 300)}\n${quoted(res.text.slice(-1500))}\nTell the user how it went.`, { label: what });
    else this.addEntry({ role: 'event', text: what });
    return { ok: true, text: res.text, session };
  }

  /** A plan did not work, or never got to run. */
  planTrouble(plan, text) {
    this.notify(`[Vicar event] Your plan "${plan.command}: ${plan.what.slice(0, 300)}"${plan.who ? ` (${plan.who})` : ''} did not work out:\n${quoted(text.slice(0, 1500))}\nTell the user and suggest what to do.`, {
      label: tr('A plan did not work out: {what}', { what: `${plan.what.slice(0, 120)}. ${text.slice(0, 300)}` }),
    });
  }

  // --- the `vicar` command ----------------------------------------------------

  /** `turn`: the one the command was started in. When that is over, it counts as outside any turn. */
  runCliCommand(argv, stdin, turn = this.current) {
    const live = turn === this.current ? turn : null;
    return runCli(argv, stdin, {
      runTool: (name, args) => this.runToolForTurn(live, name, args),
      say: (text, cards) => {
        for (const c of cards) this.tasks.setBrief(...splitCard(c));
        return this.onSay(text, live);
      },
      ask: (question) => this.ask(question, live),
      submit: (text) => (live ? this.onSubmit(text) : 'Nothing is waiting for a result right now.'),
    });
  }

  /** Tool calls from the agent belong to the turn they were made in. */
  async runToolForTurn(turn, name, args) {
    if (turn?.asked && GIVES_WORK.has(name)) return { ok: false, text: 'Not done: you asked the user a question in this turn. End it, and go on when they have answered.' };
    const emit = (turn && this.currentEmit) ?? (() => {});
    const id = 't_' + randomToken(6);
    emit({ type: 'tool_start', id, name, input: args });
    const res = await this.runner.run(name, args, { turnKind: turn?.item.kind, turnAt: turn?.item.at, sessions: turn?.item.sessions, signal: turn?.abort.signal });
    emit({ type: 'tool_end', id, name, ok: res.ok, text: res.text });
    if (turn && res.sent === false) turn.unsent = true;
    // It has seen how that agent ended: a "finished" event about it can go.
    if (res.ok && (name === 'read_session' || name === 'wait_for_session') && args?.session) {
      try {
        this.looked.set(this.fleet.resolve(String(args.session)).session.id, Date.now());
      } catch {
        /* gone meanwhile */
      }
    }
    return res;
  }

  onSay(text, turn = this.current) {
    if (turn?.item.kind === 'maintenance') return 'Not now: this was a maintenance message, so nothing is said.';
    if (turn?.asked) return 'Not said: your question ends this turn.';
    if (turn && this.currentEmit) {
      this.currentEmit({ type: 'text', delta: text });
      this.currentEmit({ type: 'break' });
      this.brain.markSaid();
      return 'Said.';
    }
    // The agent speaks up on its own, e.g. after the user answered a question in its terminal.
    this.addEntry({ role: 'assistant', text, tools: [], state: 'done' });
    this.emit('speech.say', { text });
    return 'Said.';
  }

  onSubmit(text) {
    if (!this.job) return 'Nothing is waiting for a result right now.';
    const json = parseJsonLoose(text);
    if (!json) return 'That was not valid JSON. Submit the JSON object again.';
    this.job.result = json;
    return 'Received.';
  }

  // --- confirmations --------------------------------------------------------

  /**
   * `spoken()`: { title, detail } built anew, for the language Vicar speaks.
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
        return tr('{title}? Say yes or no.', { title: [s.title, aloud(s.detail)].filter(Boolean).join(': ') });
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
      const machine = this.fleet.get(st.machineId);
      const placed = await this.attachments.deliver(ids, { machine, dir: st.dir });
      return [
        '[Vicar] The user attached these files (open them to see what they show):',
        ...placed.map((p) => `- ${p.name} (attachment ${p.id}): ${p.path}`),
        'To give one to an agent: vicar send <session> "<prompt>" --attach <attachment id>',
      ].join('\n');
    } catch (err) {
      log.warn(`attachments for the orchestrator: ${err.message}`);
      return [
        `[Vicar] The user attached ${files.map((f) => f.name).join(', ')}, but Vicar could not copy them to you (${err.message}).`,
        `You can still give them to an agent: vicar send <session> "<prompt>" --attach ${ids.join(',')}`,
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
      busy: this.busy && this.current?.item.kind !== 'maintenance',
      queued: this.queue.filter((q) => q.kind !== 'maintenance').length,
      brain: this.brainLabel(),
      brainError: this.brain.state ? null : this.brainError,
      brainStarting: this.brainStarting,
      brainSession: this.brain.sessionId(),
      brainKind: this.brain.state?.kind ?? null,
      brainWaiting: this.brainWaiting,
      confirms: this.asking ? [{ id: this.asking.id, title: this.asking.title, detail: this.asking.detail }] : [],
      attachments: this.pending,
      question: this.question && { id: this.question.id, text: this.question.text, why: this.question.why, options: this.question.options },
      held: this.held && { id: this.held.id, text: this.held.text, files: this.held.attachments.length, since: this.held.since, tokens: this.held.tokens },
    };
  }
}

/** What a confirmation is about, short enough to hear; what does not fit is said to be missing. */
function aloud(detail) {
  const text = String(detail ?? '').replace(/\s+/g, ' ').trim();
  return text.length > MAX_ALOUD ? `${text.slice(0, MAX_ALOUD)} … ${tr('and more, see the screen')}` : text;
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

/** JSON from an agent: tolerate a code fence or text around the object. */
export function parseJsonLoose(text) {
  const t = String(text ?? '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try {
    return JSON.parse(t);
  } catch {
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(t.slice(start, end + 1));
      } catch {
        /* fall through */
      }
    }
    return null;
  }
}
