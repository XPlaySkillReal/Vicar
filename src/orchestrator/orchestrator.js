// The conversation loop: queues what the user says (and fleet events), runs
// one brain turn at a time, streams the reply to the UI and the voice, and
// handles confirmations for risky tools.

import { EventEmitter } from 'node:events';
import { AnthropicBrain } from './brains/anthropic.js';
import { OpenAIBrain } from './brains/openai.js';
import { ClaudeCodeBrain } from './brains/claude-code.js';
import { AcpBrain } from './brains/acp.js';
import { ToolBridge } from './bridge.js';
import { LocalHost, RemoteHost } from './hosts.js';
import { detectAgents } from './agents.js';
import { ToolRunner, fleetContext } from './tools.js';
import { systemPrompt, userTurn } from './prompt.js';
import { randomToken } from '../crypto.js';
import { logger } from '../log.js';

const log = logger('orchestrator');
const TRANSCRIPT_MAX = 200;
const CONFIRM_TIMEOUT_MS = 90 * 1000;
const YES = /^(yes|yeah|yep|yup|sure|ok(ay)?|confirm(ed)?|do it|go ahead|approve(d)?|allow( it)?|ja|jawohl|mach( das)?|bestätigen?)\b/i;
const NO = /^(no|nope|nah|cancel|stop|don'?t|deny|abort|reject|nein|abbrechen|lass( es)?)\b/i;

export class Orchestrator extends EventEmitter {
  constructor({ settings, vault, fleet, tasks, memory = null }) {
    super();
    this.settings = settings;
    this.vault = vault;
    this.fleet = fleet;
    this.tasks = tasks;
    this.memory = memory;
    this.runner = new ToolRunner({
      fleet,
      tasks,
      settings,
      memory,
      confirm: (ask) => this.requestConfirm(ask),
    });
    this.bridge = new ToolBridge({
      definitions: () => this.runner.definitions(),
      call: (name, args) => this.runToolForCurrentTurn(name, args),
    });
    this.brain = null;
    this.brainKey = null;
    this.brainIntent = null;
    this.brainError = null;
    this.brainChain = Promise.resolve();
    this.resolved = null; // { kind, preset, host, auto }
    this.localHost = new LocalHost();
    this.remoteHosts = new Map();
    this.queue = [];
    this.busy = false;
    this.current = null; // { entry, abort }
    this.transcript = [];
    this.confirms = new Map();
    this.lastContext = null;
    this.lastMemory = null;
    this.error = null;
  }

  async start() {
    await this.bridge.start();
    this.settings.onChange((_v, patch) => {
      if (patch.orchestrator) this.ensureBrain().catch(() => {});
    });
    // Find the agent early so the UI can show which one thinks.
    setTimeout(() => this.ensureBrain().catch(() => {}), 3000).unref?.();
  }

  stop() {
    this.brain?.dispose?.();
    for (const h of this.remoteHosts.values()) h.release();
    this.bridge.stop();
  }

  // --- brain management -----------------------------------------------------

  /** The machine the orchestrator's agent CLI runs on. */
  host(id = this.settings.get().orchestrator.host) {
    if (!id || id === 'local') return this.localHost;
    const machine = this.fleet.get(id);
    if (!machine) throw new Error('The machine chosen for the orchestrator is gone. Pick another one in Settings → Orchestrator.');
    let h = this.remoteHosts.get(id);
    if (!h || h.machine !== machine) {
      h?.release();
      h = new RemoteHost(machine, this.bridge);
      this.remoteHosts.set(id, h);
    }
    return h;
  }

  /** Decide which brain thinks: an explicit choice, or the first signed-in agent CLI. */
  async resolveBrain() {
    const o = this.settings.get().orchestrator;
    const kind = o.brain || 'auto';
    if (kind === 'anthropic' || kind === 'openai') return { kind, preset: null, host: this.localHost, auto: false };
    const host = this.host(o.host);
    if (kind !== 'auto') return { kind, preset: null, host, auto: false };
    const agents = await detectAgents(host);
    const pick = agents.find((a) => a.usable);
    if (pick) return { kind: pick.brain, preset: pick.preset ?? null, host, auto: true };
    let hasKey = Boolean(process.env.ANTHROPIC_API_KEY);
    try {
      hasKey ||= Boolean(this.vault.getSecret('anthropicApiKey'));
    } catch {
      /* vault locked */
    }
    if (hasKey) return { kind: 'anthropic', preset: null, host: this.localHost, auto: true };
    const notes = agents.filter((a) => a.installed && a.note).map((a) => `${a.label} is ${a.note}`);
    throw new Error(
      `No signed-in coding agent found on ${host.label}. ${notes.length ? notes.join('; ') + '. ' : ''}` +
        `Install Claude Code, Codex, OpenCode or Antigravity there and sign in, or pick another machine in Settings → Orchestrator.`,
    );
  }

  /** Make sure the right brain exists (serialized; detection is cached). */
  ensureBrain() {
    const run = this.brainChain.then(() => this.switchBrain());
    this.brainChain = run.catch(() => {});
    return run;
  }

  async switchBrain() {
    const o = this.settings.get().orchestrator;
    const intent = JSON.stringify([o.brain || 'auto', o.host || 'local', o.anthropic, o.openai, o.claudeCode.command, o.claudeCode.model, o.acp, o.language]);
    if (this.brain && this.brainIntent === intent) return this.brain;
    let r;
    try {
      r = await this.resolveBrain();
    } catch (err) {
      this.brain?.dispose?.();
      this.brain = null;
      this.brainKey = null;
      this.brainIntent = null;
      this.resolved = null;
      this.brainError = err.message;
      this.emitState();
      throw err;
    }
    const key = JSON.stringify([r.kind, r.preset, r.host.id, intent]);
    if (this.brain && this.brainKey === key) {
      this.brainIntent = intent;
      return this.brain;
    }
    this.brain?.dispose?.();
    const deps = {
      settings: this.settings,
      vault: this.vault,
      runner: this.runner,
      bridge: this.bridge,
      host: r.host,
      preset: r.preset,
      system: systemPrompt({ language: o.language }),
    };
    const Brain = { anthropic: AnthropicBrain, openai: OpenAIBrain, 'claude-code': ClaudeCodeBrain, acp: AcpBrain }[r.kind];
    if (!Brain) throw new Error(`Unknown brain "${r.kind}"`);
    this.brain = new Brain(deps);
    this.brainKey = key;
    this.brainIntent = intent;
    this.resolved = r;
    this.brainError = null;
    this.lastContext = null;
    this.lastMemory = null;
    log.info(`brain: ${this.brainLabel()}${r.auto ? ' (automatic)' : ''}`);
    this.emitState();
    return this.brain;
  }

  brainLabel() {
    if (!this.brain) return null;
    const host = this.resolved?.host;
    return `${this.brain.label()}${host && this.resolved.kind !== 'anthropic' && this.resolved.kind !== 'openai' ? ` on ${host.label}` : ''}`;
  }

  /** For background jobs (memory reflection): the agent and machine in use. */
  async sideAgent() {
    await this.ensureBrain();
    return this.resolved;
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

  cancel() {
    this.queue = this.queue.filter((q) => q.kind !== 'user');
    this.current?.abort.abort();
    for (const c of this.confirms.values()) this.resolveConfirm(c.id, false);
  }

  newConversation() {
    this.cancel();
    this.brain?.reset?.();
    this.lastContext = null;
    this.lastMemory = null;
    this.addEntry({ role: 'system', text: 'New conversation' });
  }

  async pump() {
    if (this.busy) return;
    const item = this.queue.shift();
    if (!item) return;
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

  buildContent(item, brain) {
    const fresh = brain.turnCount() === 0;
    if (fresh) {
      this.lastContext = null;
      this.lastMemory = null;
    }
    const ctx = fleetContext(this.fleet);
    const context = ctx === this.lastContext ? 'Unchanged since the previous message.' : ctx;
    this.lastContext = ctx;
    let memoryBlock = this.memory?.contextBlock?.(item.text, { fresh }) ?? null;
    if (memoryBlock && memoryBlock === this.lastMemory) memoryBlock = null;
    else if (memoryBlock) this.lastMemory = memoryBlock;
    const recap = fresh ? this.pendingRecap : null;
    this.pendingRecap = null;
    let content = userTurn({ text: item.text, context, recap, kind: item.kind });
    if (memoryBlock) content = `${memoryBlock}\n\n${content}`;
    return content;
  }

  /** Short plain-text recap of recent exchanges, used when a conversation is restarted. */
  buildRecap() {
    const lines = [];
    for (const e of this.transcript.slice(-16)) {
      if (e.role === 'user') lines.push(`User: ${e.text}`);
      else if (e.role === 'assistant' && e.text) lines.push(`Vicar: ${e.text.slice(0, 300)}`);
    }
    return lines.join('\n') || null;
  }

  async runTurn(item) {
    let brain;
    try {
      brain = await this.ensureBrain();
    } catch (err) {
      this.addEntry({ role: 'system', text: err.message, state: 'error' });
      return;
    }
    const o = this.settings.get().orchestrator;
    // API brains keep history client-side; start a fresh conversation (with a
    // recap) instead of editing old turns once it gets long.
    if (brain.messages && brain.turnCount() >= (o.historyTurns || 24)) {
      this.pendingRecap = this.buildRecap();
      brain.reset();
    }

    if (item.kind === 'user') this.addEntry({ role: 'user', text: item.text, source: item.source });
    else this.addEntry({ role: 'event', text: item.text.replace(/^\[Vicar event\]\s*/gm, '') });
    const entry = this.addEntry({ role: 'assistant', text: '', tools: [], state: 'streaming' });
    const abort = new AbortController();
    this.current = { entry, abort };
    this.emit('speech.start', { id: entry.id });
    const started = Date.now();
    const usedTools = [];

    const emit = (ev) => {
      if (ev.type === 'text') {
        entry.text += ev.delta;
        this.emit('transcript.delta', { id: entry.id, delta: ev.delta });
        this.emit('speech.delta', { id: entry.id, delta: ev.delta });
      } else if (ev.type === 'break') {
        if (entry.text && !/\s$/.test(entry.text)) {
          entry.text += ' ';
          this.emit('transcript.delta', { id: entry.id, delta: ' ' });
          this.emit('speech.delta', { id: entry.id, delta: ' ' });
        }
        this.emit('speech.flush', { id: entry.id });
      } else if (ev.type === 'tool_start') {
        const tool = { id: ev.id, name: ev.name, input: ev.input, state: 'running' };
        entry.tools.push(tool);
        usedTools.push(ev.name);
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
      const content = this.buildContent(item, brain);
      await brain.turn({ content, emit, signal: abort.signal });
      entry.state = 'done';
    } catch (err) {
      error = err;
      entry.state = abort.signal.aborted ? 'cancelled' : 'error';
      if (!abort.signal.aborted) {
        log.warn(err.message);
        entry.error = err.message;
      }
    } finally {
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

  /** Tool calls arriving through the MCP bridge belong to the running turn. */
  async runToolForCurrentTurn(name, args) {
    const emit = this.currentEmit ?? (() => {});
    const id = 'b_' + randomToken(6);
    emit({ type: 'tool_start', id, name, input: args });
    const res = await this.runner.run(name, args);
    emit({ type: 'tool_end', id, name, ok: res.ok, text: res.text });
    return res;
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
    let label = null;
    try {
      label = this.brainLabel();
    } catch {
      /* ignore */
    }
    return {
      busy: this.busy,
      queued: this.queue.length,
      brain: label,
      brainAuto: Boolean(this.resolved?.auto),
      brainError: this.brainError,
      confirms: [...this.confirms.values()].map(({ id, title, detail }) => ({ id, title, detail })),
    };
  }
}

function shortError(msg) {
  const first = String(msg).split(/[.\n]/)[0];
  return first.length > 120 ? first.slice(0, 120) : first;
}
