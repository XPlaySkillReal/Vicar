// The conversation loop: queues what the user says (and fleet events), hands
// one message at a time to the orchestrator agent in herdr (brain.js), streams
// what it says to the UI and the voice, and handles confirmations for risky
// commands. Where Claude Code is not available for the memory review
// (memory/reflect.js), the same agent does it as a quiet "maintenance" message.

import { EventEmitter } from 'node:events';
import { HerdrBrain } from './brain.js';
import { ToolBridge } from './bridge.js';
import { runCli } from './cli.js';
import { LocalHost, RemoteHost } from './hosts.js';
import { ToolRunner, fleetContext } from './tools.js';
import { userTurn } from './prompt.js';
import { confirmationAnswer, heldAnswer } from './confirm.js';
import { LOCAL_ID } from '../herdr/fleet.js';
import { readJson, writeFileAtomic } from '../config.js';
import { randomToken } from '../crypto.js';
import { logger } from '../log.js';
import { spokenLanguage } from '../voice/tts.js';
import { tr, trError } from '../../web/js/i18n.js';
import { MAX_FILES } from '../attachments.js';

const log = logger('orchestrator');
const TRANSCRIPT_MAX = 200;
const SAVE_MS = 1000;
const CONFIRM_TIMEOUT_MS = 90 * 1000;
const RETRY_START_MS = 30 * 1000;
const LIMIT_PAUSE_MS = 20 * 60 * 1000; // after "usage limit reached", how long events do not go to its agent

const firstAnswer = (languages, read) => languages.map(read).find((a) => a != null) ?? null;

export class Orchestrator extends EventEmitter {
  constructor({ settings, fleet, tasks, memory = null, questions = null, usage = null, attachments = null, souffleur = null, cache = null, later = null, file = null }) {
    super();
    this.settings = settings;
    this.fleet = fleet;
    this.tasks = tasks;
    this.memory = memory;
    this.questions = questions;
    this.usage = usage;
    this.attachments = attachments;
    this.cache = cache;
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
      hostFor: (m) => this.hostFor(m),
      confirm: (ask) => this.requestConfirm(ask),
    });
    this.bridge = new ToolBridge({ cli: (argv, stdin) => this.runCliCommand(argv, stdin) });
    this.localHost = new LocalHost();
    this.remoteHosts = new Map();
    this.brain = new HerdrBrain({ settings, fleet, bridge: this.bridge, hostFor: (m) => this.hostFor(m) });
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
    this.confirms = new Map();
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
    return this.hostFor(machine);
  }

  /** Start or adopt the agent; quietly retried while its machine is not online yet. */
  startBrain({ force = false } = {}) {
    const o = this.settings.get().orchestrator;
    const key = JSON.stringify([o.machine, o.agent, o.args, o.models, o.language]);
    if (!force) {
      if (this.brain.state || this.brainStarting || this.busy) return;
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
    if (this.confirms.size && languages.some((l) => ['yes', 'no'].includes(confirmationAnswer(text, l)))) return true;
    return Boolean(this.held) && languages.some((l) => heldAnswer(text, l));
  }

  /** Something the user said or typed. */
  say(text, { source = 'text' } = {}) {
    const t = String(text ?? '').trim();
    if (!t && !this.pending.length) return;
    // A pending confirmation takes a spoken yes/no first.
    const pending = [...this.confirms.values()].at(-1);
    const languages = this.answerLanguages();
    const answer = pending && firstAnswer(languages, (l) => confirmationAnswer(t, l));
    if (answer) {
      this.resolveConfirm(pending.id, answer === 'yes');
      if (answer !== 'unclear') {
        this.addEntry({ role: 'user', text: t, source });
        return;
      }
      // "ok, but …": nothing runs, and the agent gets the whole sentence.
    }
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
    this.queue.push({ kind: 'user', text, source, attachments });
    if (attachments.length) this.emitState();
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
   */
  notify(text, { valid = null, label = null, urgent = false } = {}) {
    const part = { text, valid, label, urgent };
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
    if (this.held) this.settleHeld(this.held.id, 'discard');
    this.queue = this.queue.filter((q) => q.kind !== 'user');
    this.current?.abort.abort();
    for (const c of this.confirms.values()) this.resolveConfirm(c.id, false);
  }

  /** A message held back goes into the new conversation. */
  newConversation() {
    const held = this.held;
    this.held = null;
    this.cancel();
    this.memory?.conversationEnded?.();
    const closed = this.brain.reset().catch(() => {});
    this.lastContext = null;
    this.addEntry({ role: 'system', text: tr('New conversation') });
    this.emitState();
    // Only once the old agent is gone, or it would be picked up again.
    if (held) closed.then(() => this.enqueue(held));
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
    const ctx = fleetContext(this.fleet, this.questions, this.usage);
    const context = ctx === this.lastContext ? null : ctx;
    this.lastContext = ctx;
    const memoryBlock = this.memory?.contextBlock?.(item.text, { fresh: this.brain.turnCount() === 0 }) ?? null;
    const text = files ? `${item.text || '(no text, only the files below)'}\n\n${files}` : item.text;
    let content = userTurn({ text, context, kind: item.kind });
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
      const content = this.buildContent(item, await this.placeFiles(item));
      await this.brain.turn({ content, emit, signal: abort.signal });
      this.brainError = null;
      this.limitedUntil = 0;
      entry.state = 'done';
    } catch (err) {
      error = err;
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
      await this.brain.turn({ content, emit: () => {}, signal: abort.signal, quiet: true });
    } catch (err) {
      log.info(`background job skipped: ${err.message}`);
    } finally {
      const result = this.job?.result ?? null;
      this.job = null;
      this.current = null;
      item.resolve(result);
    }
  }

  // --- the `vicar` command ----------------------------------------------------

  runCliCommand(argv, stdin) {
    return runCli(argv, stdin, {
      runTool: (name, args) => this.runToolForCurrentTurn(name, args),
      say: (text) => this.onSay(text),
      submit: (text) => this.onSubmit(text),
    });
  }

  /** Tool calls from the agent belong to the running turn. */
  async runToolForCurrentTurn(name, args) {
    const emit = this.currentEmit ?? (() => {});
    const id = 't_' + randomToken(6);
    emit({ type: 'tool_start', id, name, input: args });
    const res = await this.runner.run(name, args, { turnKind: this.current?.item.kind, signal: this.current?.abort.signal });
    emit({ type: 'tool_end', id, name, ok: res.ok, text: res.text });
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

  onSay(text) {
    if (this.current?.item.kind === 'maintenance') return 'Not now: this was a maintenance message, so nothing is said.';
    if (this.currentEmit) {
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

  /** `spokenTitle()`: the title built anew, for the language Vicar speaks. */
  requestConfirm({ title, detail, spokenTitle = () => title }) {
    const id = 'c_' + randomToken(6);
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.resolveConfirm(id, false), CONFIRM_TIMEOUT_MS);
      this.confirms.set(id, { id, title, detail, resolve, timer });
      this.emit('confirm.request', { id, title, detail });
      this.emit('speech.say', { text: () => tr('{title}? Say yes or no.', { title: spokenTitle() }), unasked: this.current?.item?.kind === 'event', urgent: true });
    });
  }

  resolveConfirm(id, approved) {
    const c = this.confirms.get(id);
    if (!c) return;
    clearTimeout(c.timer);
    this.confirms.delete(id);
    c.resolve(Boolean(approved));
    this.emit('confirm.done', { id, approved: Boolean(approved) });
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
      const saved = readJson(this.file, []);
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
      brainModel: this.brain.state?.model || null,
      brainWaiting: this.brainWaiting,
      confirms: [...this.confirms.values()].map(({ id, title, detail }) => ({ id, title, detail })),
      attachments: this.pending,
      held: this.held && { id: this.held.id, text: this.held.text, files: this.held.attachments.length, since: this.held.since, tokens: this.held.tokens },
    };
  }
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
