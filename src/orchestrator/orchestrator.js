// The conversation loop: queues what the user says (and fleet events), hands
// one message at a time to the orchestrator agent in herdr (brain.js), streams
// what it says to the UI and the voice, and handles confirmations for risky
// commands. Background memory reflection runs through the same agent as a
// quiet "maintenance" message when the user is not talking.

import { EventEmitter } from 'node:events';
import { HerdrBrain } from './brain.js';
import { ToolBridge } from './bridge.js';
import { runCli } from './cli.js';
import { LocalHost, RemoteHost } from './hosts.js';
import { ToolRunner, fleetContext } from './tools.js';
import { userTurn } from './prompt.js';
import { LOCAL_ID } from '../herdr/fleet.js';
import { randomToken } from '../crypto.js';
import { logger } from '../log.js';

const log = logger('orchestrator');
const TRANSCRIPT_MAX = 200;
const CONFIRM_TIMEOUT_MS = 90 * 1000;
const RETRY_START_MS = 30 * 1000;
const YES = /^(yes|yeah|yep|yup|sure|ok(ay)?|confirm(ed)?|do it|go ahead|approve(d)?|allow( it)?|ja|jawohl|mach( das)?|bestätigen?)\b/i;
const NO = /^(no|nope|nah|cancel|stop|don'?t|deny|abort|reject|nein|abbrechen|lass( es)?)\b/i;

export class Orchestrator extends EventEmitter {
  constructor({ settings, fleet, tasks, memory = null, questions = null }) {
    super();
    this.settings = settings;
    this.fleet = fleet;
    this.tasks = tasks;
    this.memory = memory;
    this.questions = questions;
    this.runner = new ToolRunner({
      fleet,
      tasks,
      settings,
      memory,
      questions,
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
    this.current = null; // { entry, abort, item }
    this.currentEmit = null;
    this.job = null; // background job waiting for `vicar submit`
    this.transcript = [];
    this.confirms = new Map();
    this.lastContext = null;
    this.lastMemory = null;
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
    this.brain.dispose();
    for (const h of this.remoteHosts.values()) h.release();
    this.bridge.stop();
  }

  // --- the orchestrator agent -------------------------------------------------

  hostFor(machine) {
    if (machine.id === LOCAL_ID) return this.localHost;
    if (machine.def.kind !== 'ssh') {
      throw new Error(`The orchestrator can run on this computer or on a machine connected with Vicar's built-in SSH. ${machine.label} uses system ssh.`);
    }
    let h = this.remoteHosts.get(machine.id);
    if (!h || h.machine !== machine) {
      h?.release();
      h = new RemoteHost(machine, this.bridge);
      this.remoteHosts.set(machine.id, h);
    }
    return h;
  }

  /** Start or adopt the agent; quietly retried while its machine is not online yet. */
  startBrain({ force = false } = {}) {
    const o = this.settings.get().orchestrator;
    const key = JSON.stringify([o.machine, o.agent, o.args, o.language]);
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

  isBrainSession(sessionId) {
    return sessionId === this.brain.sessionId();
  }

  // --- input ----------------------------------------------------------------

  /** Something the user said or typed. */
  say(text, { source = 'text' } = {}) {
    const t = String(text ?? '').trim();
    if (!t) return;
    // A pending confirmation takes a spoken yes/no first.
    const pending = [...this.confirms.values()].at(-1);
    if (pending && (YES.test(t) || NO.test(t))) {
      this.addEntry({ role: 'user', text: t, source });
      this.resolveConfirm(pending.id, YES.test(t));
      return;
    }
    // The user comes first: stop a background job.
    if (this.current?.item.kind === 'maintenance') this.current.abort.abort();
    this.queue.push({ kind: 'user', text: t, source });
    this.pump();
  }

  /** A fleet event the orchestrator should look at and report on. */
  notify(text) {
    const last = this.queue.at(-1);
    if (last?.kind === 'event') last.text += `\n${text}`;
    else this.queue.push({ kind: 'event', text });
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
    this.queue = this.queue.filter((q) => q.kind !== 'user');
    this.current?.abort.abort();
    for (const c of this.confirms.values()) this.resolveConfirm(c.id, false);
  }

  newConversation() {
    this.cancel();
    this.brain.reset().catch(() => {});
    this.lastContext = null;
    this.lastMemory = null;
    this.addEntry({ role: 'system', text: 'New conversation' });
    this.emitState();
  }

  async pump() {
    if (this.busy) return;
    const item = this.queue.shift();
    if (!item) return;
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

  buildContent(item) {
    if (this.brain.turnCount() === 0) {
      this.lastContext = null;
      this.lastMemory = null;
    }
    const ctx = fleetContext(this.fleet, this.questions);
    const context = ctx === this.lastContext ? null : ctx;
    this.lastContext = ctx;
    let memoryBlock = this.memory?.contextBlock?.(item.text, { fresh: this.brain.turnCount() === 0 }) ?? null;
    if (memoryBlock && memoryBlock === this.lastMemory) memoryBlock = null;
    else if (memoryBlock) this.lastMemory = memoryBlock;
    let content = userTurn({ text: item.text, context, kind: item.kind });
    if (memoryBlock) content = `${memoryBlock}\n\n${content}`;
    return content;
  }

  async runTurn(item) {
    if (item.kind === 'user') this.addEntry({ role: 'user', text: item.text, source: item.source });
    else this.addEntry({ role: 'event', text: item.text.replace(/^\[Vicar event\]\s*/gm, '') });
    const entry = this.addEntry({ role: 'assistant', text: '', tools: [], state: 'streaming' });
    const abort = new AbortController();
    this.current = { entry, abort, item };
    this.emit('speech.start', { id: entry.id });
    const started = Date.now();

    const emit = (ev) => {
      if (ev.type === 'text') {
        let delta = ev.delta;
        if (entry.text && !/\s$/.test(entry.text) && !/^\s/.test(delta)) delta = ' ' + delta;
        entry.text += delta;
        this.emit('transcript.delta', { id: entry.id, delta });
        this.emit('speech.delta', { id: entry.id, delta });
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
      const content = this.buildContent(item);
      await this.brain.turn({ content, emit, signal: abort.signal });
      this.brainError = null;
      entry.state = 'done';
    } catch (err) {
      error = err;
      entry.state = abort.signal.aborted ? 'cancelled' : 'error';
      if (!abort.signal.aborted) {
        log.warn(err.message);
        entry.error = err.message;
        if (!this.brain.state) this.brainError = err.message;
      }
    } finally {
      this.brainStarting = false;
      this.brainWaiting = false;
      this.current = null;
      this.currentEmit = null;
    }
    this.emit('transcript.done', { id: entry.id, state: entry.state, error: entry.error ?? null, text: entry.text });
    this.emit('speech.end', { id: entry.id, cancelled: entry.state === 'cancelled' });
    if (error && entry.state === 'error') {
      this.emit('speech.say', { text: 'Something went wrong. ' + shortError(error.message) });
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
    const res = await this.runner.run(name, args, { turnKind: this.current?.item.kind });
    emit({ type: 'tool_end', id, name, ok: res.ok, text: res.text });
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

  requestConfirm({ title, detail }) {
    const id = 'c_' + randomToken(6);
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.resolveConfirm(id, false), CONFIRM_TIMEOUT_MS);
      this.confirms.set(id, { id, title, detail, resolve, timer });
      this.emit('confirm.request', { id, title, detail });
      this.emit('speech.say', { text: `${title}? Say yes or no.` });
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

  // --- transcript & state ---------------------------------------------------

  addEntry(partial) {
    const entry = { id: 'e_' + randomToken(6), ts: Date.now(), ...partial };
    this.transcript.push(entry);
    if (this.transcript.length > TRANSCRIPT_MAX) this.transcript.splice(0, this.transcript.length - TRANSCRIPT_MAX);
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
      brainAuto: this.settings.get().orchestrator.agent === 'auto',
      brainError: this.brain.state ? null : this.brainError,
      brainStarting: this.brainStarting,
      brainSession: this.brain.sessionId(),
      brainWaiting: this.brainWaiting,
      confirms: [...this.confirms.values()].map(({ id, title, detail }) => ({ id, title, detail })),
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
