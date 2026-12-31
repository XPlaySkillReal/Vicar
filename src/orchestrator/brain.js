// The orchestrator's brain: a thread like any other, on the machine chosen in
// the settings, whose agent has Vicar's tools (toolset.js) and nothing else.
// It lives with its host, so its conversation outlasts a restart of Vicar.

import { setTimeout as sleep } from 'node:timers/promises';
import { LOCAL_ID, ORCHESTRATOR } from '../fleet/fleet.js';
import { agentLabel, isAgent } from './agents.js';
import { instructions } from './prompt.js';
import { TOOLS } from './toolset.js';
import { logger } from '../log.js';
import { tr, trError } from '../../web/js/i18n.js';

const log = logger('brain');
const TURN_MS = 15 * 60 * 1000;
const PREFERRED = ['claude', 'codex', 'opencode', 'agy'];

export class Brain {
  /** @param {{ settings: object, fleet: object, onTool: (call: object) => Promise<{ok: boolean, text: string}> }} o */
  constructor({ settings, fleet, onTool }) {
    this.settings = settings;
    this.fleet = fleet;
    this.onTool = onTool;
    this.state = null; // { machine, threadId, kind, dir }
    this.turns = 0;
    this.current = null; // the running turn
    this.wired = new WeakSet();
  }

  config() {
    const o = this.settings.get().orchestrator;
    return { machine: o.machine || LOCAL_ID, agent: o.agent || 'auto', models: o.models ?? {}, language: o.language || 'English' };
  }

  label() {
    return this.state && tr('{who} on {machine}', { who: agentLabel(this.state.kind), machine: this.state.machine.label });
  }

  sessionId() {
    return this.state ? `${this.state.machine.id}/${this.state.threadId}` : null;
  }

  /** Its thread as the host last reported it. */
  thread() {
    return this.state?.machine.all.get(this.state.threadId) ?? null;
  }

  status() {
    return this.thread()?.status ?? null;
  }

  turnCount() {
    return this.turns;
  }

  isTurn(id) {
    return Boolean(id) && this.current?.id === id;
  }

  ensure() {
    // The thread of the last conversation is still being closed: not that one.
    if (this.resetting) return this.resetting.then(() => this.ensure());
    this.starting ??= this.attachChosen().finally(() => (this.starting = null));
    return this.starting;
  }

  /** What was chosen while it started counts, too: then it goes on with that. */
  async attachChosen() {
    for (;;) {
      const chosen = JSON.stringify(this.config());
      const changed = () => JSON.stringify(this.config()) !== chosen;
      try {
        const state = await this.attach();
        if (!changed()) return state;
      } catch (err) {
        if (!changed()) throw err;
      }
    }
  }

  /** The machine it is set to run on. */
  machine() {
    const { machine: id } = this.config();
    const machine = this.fleet.get(id);
    if (!machine) throw trError(() => tr('The machine chosen for the orchestrator is gone. Pick another one in Settings → Orchestrator.'));
    if (machine.kind === 'remote') throw trError(() => tr('The orchestrator cannot run on {machine}: agents for it run on this computer. Pick this computer in Settings → Orchestrator.', { machine: machine.label }));
    return machine;
  }

  async attach() {
    const cfg = this.config();
    // Another agent or machine was picked: if that one does not start, nothing pretends to run.
    if (this.state && (this.state.machine.id !== cfg.machine || (cfg.agent !== 'auto' && this.state.kind !== cfg.agent))) this.state = null;
    const machine = this.machine();
    if (machine.status !== 'online') {
      const { label, status, error } = machine;
      throw trError(() => `${tr('{machine} is {state}', { machine: label, state: tr(status === 'error' ? 'not reachable' : status) })}${error ? ` (${error})` : ''}.`);
    }
    const kind = cfg.agent === 'auto' ? await this.pickKind(machine) : cfg.agent;
    if (!isAgent(kind)) throw trError(() => tr('Vicar does not support "{kind}" as the orchestrator. Pick another agent in Settings → Orchestrator.', { kind }));
    const model = String(cfg.models[kind] ?? '').trim();
    const system = instructions({ language: cfg.language });
    this.wire(machine);
    // The same for an agent picked automatically, and a machine that was set up anew.
    if (this.state && (this.state.machine !== machine || this.state.kind !== kind)) this.state = null;

    const { machine: at, threadId } = this.state ?? {};
    const own = [...machine.all.values()].filter((t) => t.role === ORCHESTRATOR && t.agent === kind).sort((a, b) => b.created - a.created);
    let t = at === machine ? own.find((x) => x.id === threadId) : own[0];
    if (t) {
      if (t.model !== model || t.systemKey !== keyOf(system)) await machine.call('thread.update', { thread: t.id, model, system, systemKey: keyOf(system) });
    } else {
      const dir = process.env.VICAR_BRAIN_DIR && machine.id === LOCAL_ID ? process.env.VICAR_BRAIN_DIR : `${machine.home}/.cache/vicar/brain`;
      await machine.exec(`umask 077; mkdir -p '${dir.replaceAll("'", `'\\''`)}'`);
      t = await machine.call('thread.create', { agent: kind, cwd: dir, model, mode: 'ask', role: ORCHESTRATOR, toolkit: ORCHESTRATOR, system, systemKey: keyOf(system), title: 'Vicar' });
      log.info(`started ${agentLabel(kind)} on ${machine.label}`);
    }
    // Of an agent or machine chosen before: its conversation is over.
    for (const m of this.fleet.list()) for (const x of m.kind === 'remote' ? [] : m.all.values()) if (x.role === ORCHESTRATOR && x.id !== t.id && m.status === 'online') m.call('thread.delete', { thread: x.id }).catch(() => {});
    if (this.state?.threadId !== t.id) this.turns = 0;
    this.state = { machine, threadId: t.id, kind, dir: t.cwd };
    return this.state;
  }

  /** Offer the tools there, and answer their calls. */
  wire(machine) {
    if (this.wired.has(machine)) return;
    this.wired.add(machine);
    machine.offerTools(ORCHESTRATOR, TOOLS);
    machine.on('tool', async (call) => {
      const res = await Promise.resolve()
        .then(() => (machine.all.get(call.thread)?.role === ORCHESTRATOR ? this.onTool(call) : { ok: false, text: 'These tools are not for this thread.' }))
        .catch((err) => ({ ok: false, text: `Error: ${err.message}` }));
      machine.call('tool.result', { id: call.id, ok: res.ok, text: res.text }).catch((err) => log.warn(err.message));
    });
  }

  /** Automatic: the agent this machine already uses most, else the first that is ready. */
  async pickKind(machine) {
    const ready = (await machine.agents()).filter((a) => a.installed && a.signedIn !== false).map((a) => a.id);
    const running = [...machine.all.values()].find((t) => t.role === ORCHESTRATOR && ready.includes(t.agent));
    if (running) return running.agent;
    const counts = new Map();
    for (const t of machine.threads.values()) if (!t.role) counts.set(t.agent, (counts.get(t.agent) ?? 0) + 1);
    const used = [...counts].sort((x, y) => y[1] - x[1]).map(([k]) => k).find((k) => ready.includes(k));
    const kind = used ?? PREFERRED.find((k) => ready.includes(k));
    if (!kind) throw trError(() => tr('No coding agent is ready on {machine}. Install Claude Code, Codex, OpenCode or Antigravity there and sign in, or pick another machine in Settings → Orchestrator.', { machine: machine.label }));
    return kind;
  }

  /** One message to the agent; resolves when its turn is over. What it writes goes to `emit` as it comes. */
  async turn({ content, emit, signal }) {
    const { machine, threadId } = await this.ensure();
    if (signal?.aborted) return; // stopped before it got anything
    const mine = new Map(); // text item -> what was passed on of it
    const ended = new Set(); // text items that are complete
    const onItems = ({ thread, items, delta }) => {
      if (thread !== threadId) return;
      for (const i of items ?? []) {
        if (i.type !== 'text' || i.parent || i.hidden || i.at < started - 1000) continue;
        const said = mine.get(i.id) ?? '';
        const text = i.text ?? '';
        if (text.startsWith(said) && text.length > said.length) emit({ type: 'text', delta: text.slice(said.length) });
        mine.set(i.id, text);
        if (!i.streaming && !ended.has(i.id)) {
          ended.add(i.id);
          emit({ type: 'break' });
        }
      }
      if (delta?.field === 'text' && mine.has(delta.id)) {
        mine.set(delta.id, mine.get(delta.id) + delta.text);
        emit({ type: 'text', delta: delta.text });
      }
    };
    const started = Date.now();
    await machine.watch(threadId, { limit: 1 });
    machine.on('items', onItems);
    let settle;
    const over = new Promise((r) => (settle = r));
    const onEnded = (e) => e.thread.id === threadId && e.turn === this.current?.id && settle(e);
    machine.on('ended', onEnded);
    const onAbort = () => machine.call('thread.interrupt', { thread: threadId }).catch(() => {});
    signal?.addEventListener('abort', onAbort, { once: true });
    const cur = (this.current = { id: null });
    try {
      // Nothing of an earlier message may still wait there.
      const before = this.thread();
      if (before && before.status !== 'idle') {
        await machine.call('thread.interrupt', { thread: threadId });
        for (let i = 0; i < 100 && this.status() !== 'idle'; i++) await sleep(100);
      }
      for (const q of before?.queue ?? []) await machine.call('thread.unqueue', { thread: threadId, id: q.id });
      const sent = await machine.call('thread.send', { thread: threadId, text: content, source: 'vicar' });
      // At a usage limit it was only put in the queue. Nothing of yours may wait there to run days later: it is tried now, and works or fails.
      cur.id = sent.turn ?? (await machine.call('thread.sendQueued', { thread: threadId, id: sent.queued }));
      if (!cur.id) {
        await machine.call('thread.unqueue', { thread: threadId, id: sent.queued }).catch(() => {}); // you are told that it failed: then it must not run later
        const t = this.thread();
        throw t?.limitedUntil > Date.now() ? limitError(t) : trError(() => tr('The orchestrator agent was still busy and did not take the message. Send it again.'));
      }
      if (signal?.aborted) onAbort();
      const end = await Promise.race([over, this.watchdog(cur, machine, threadId)]);
      this.turns += 1;
      if (end.state === 'error') {
        if (end.code === 'limit') throw limitError({ error: end.error });
        throw new Error(end.error);
      }
    } finally {
      this.current = null;
      signal?.removeEventListener('abort', onAbort);
      machine.off('items', onItems);
      machine.off('ended', onEnded);
      machine.unwatch(threadId);
    }
  }

  /** The end of a turn can pass while the connection is away: then its thread says it. */
  async watchdog(cur, machine, threadId) {
    const until = Date.now() + TURN_MS;
    for (;;) {
      await sleep(2000, null, { ref: false });
      if (this.current !== cur) return { state: 'done' };
      if (machine.status !== 'online') {
        if (Date.now() < until) continue;
        throw trError(() => tr('{machine} is not connected.', { machine: machine.label }));
      }
      const t = machine.all.get(threadId);
      if (!t) throw trError(() => tr('The orchestrator’s thread was deleted. It starts again with your next message.'));
      if (t.status === 'idle' && Date.now() - (t.doneAt ?? 0) > 1500 && t.lastTurnAt && t.doneAt > t.lastTurnAt) return { state: t.lastState, error: t.error, code: t.limitedUntil > Date.now() ? 'limit' : null };
      if (Date.now() > until) {
        machine.call('thread.interrupt', { thread: threadId }).catch(() => {});
        throw trError(() => tr('The orchestrator agent is still busy after 15 minutes.'));
      }
    }
  }

  /** New conversation: delete the thread; the next message starts a fresh one. */
  reset() {
    const { starting } = this;
    let st = this.state;
    this.state = null;
    this.turns = 0;
    const run = (async () => {
      if (starting) st = (await starting.catch(() => null)) ?? st;
      this.state = null;
      if (st?.machine.status === 'online') await st.machine.call('thread.delete', { thread: st.threadId });
    })().finally(() => {
      if (this.resetting === run) this.resetting = null;
    });
    this.resetting = run;
    return run;
  }

  dispose() {
    this.state = null;
  }
}

const limitError = (t) => trError(() => tr('The orchestrator itself is at its usage limit: “{text}”. Until it can go on, Vicar only shows what your agents report.', { text: t?.error ?? '' }), { code: 'limited' });

/** Tells one version of the instructions from another. */
function keyOf(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
