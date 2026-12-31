// Every server Vicar knows, with the threads of its agents. A thread is called
// "<machineId>/<threadId>" everywhere outside its machine ("session" is the
// older word for it, still used in the code).

import os from 'node:os';
import { EventEmitter } from 'node:events';
import { Machine, statusOf } from './machine.js';
import { RemoteMachine, RemovedMachine, listRemotes } from './remotes.js';
import { HOST_VERSION } from './install.js';
import { logger } from '../log.js';
import { tr } from '../../web/js/i18n.js';

const log = logger('fleet');
export const LOCAL_ID = 'local';
export const ORCHESTRATOR = 'orchestrator'; // the role of the orchestrator's own thread
const REMOTES_MS = 3000; // `vicar remote add` is another process: look what it did

export class Fleet extends EventEmitter {
  /** `heard` (heard.js): up to when the ends of turns are known, per machine. */
  constructor({ vault, heard = new Map() }) {
    super();
    this.vault = vault;
    this.heard = heard;
    this.machines = new Map();
    this.changeTimer = null;
    this.answering = new Set(); // asks and plans whose answer is on its way
    this.projectOf = (_machineId, cwd) => cwd ?? null; // the project a folder belongs to (projects.js)
    this.beforeWork = null; // (machine, thread): before its agent gets something to do
    vault.on('unlocked', () => this.syncFromVault());
    vault.on('machines', () => this.syncFromVault());
    vault.on('locked', () => this.dropVaultMachines());
  }

  start() {
    this.ensureLocal();
    this.syncRemotes();
    this.remotesTimer = setInterval(() => this.syncRemotes(), REMOTES_MS);
    this.remotesTimer.unref?.();
    if (this.vault.unlocked) this.syncFromVault();
  }

  ensureLocal() {
    if (!this.machines.has(LOCAL_ID)) this.add(new Machine({ id: LOCAL_ID, label: os.hostname(), kind: 'local' }, { heard: this.heard }));
  }

  /** Machines whose agents run here (remotes.js), as they are set up right now. */
  syncRemotes() {
    const local = this.machines.get(LOCAL_ID);
    const defs = new Map(listRemotes().map((d) => [d.id, d]));
    // Removed, but threads of it are still here: never out of sight.
    for (const t of local?.all.values() ?? []) {
      const id = t.via?.id;
      if (id && !defs.has(id)) defs.set(id, { id, label: tr('{name} (removed)', { name: id }), kind: 'remote', removed: true });
    }
    for (const [id, m] of this.machines) {
      if (m.kind !== 'remote' || JSON.stringify(defs.get(id)) === JSON.stringify(m.def)) continue;
      this.drop(id);
      this.scheduleChange();
    }
    for (const [id, def] of defs) if (!this.machines.has(id)) this.add(def.removed ? new RemovedMachine(def, { local }) : new RemoteMachine(def, { local }));
  }

  /** The machine a thread works on: `machine` itself, or one its agents reach from here. */
  ownerOf(machine, thread) {
    return (thread.via && this.machines.get(thread.via.id)) || machine;
  }

  add(machine) {
    this.machines.set(machine.id, machine);
    machine.on('change', () => this.scheduleChange());
    machine.beforeWork = (t) => this.beforeWork?.(this.ownerOf(machine, t), t);
    machine.on('status', () => {
      this.scheduleChange();
      if (machine.status === 'online') this.emit('machine-online', machine.id);
    });
    const session = (t) => this.describe(this.ownerOf(machine, t), t);
    machine.on('thread-status', ({ thread, from, to }) => thread.role || this.emit('agent-status', { session: session(thread), from, to }));
    machine.on('ask', ({ thread, item }) => thread.role || this.emit('ask', { session: session(thread), item }));
    machine.on('ended', (e) => e.thread.role || this.emit('ended', { ...e, session: session(e.thread) }));
    machine.on('gone', ({ thread }) => this.emit('gone', { session: session(thread) }));
    machine.on('items', (d) => this.emit('items', { ...d, machineId: machine.id }));
    machine.on('limits', () => this.emit('limits'));
    machine.start();
    this.scheduleChange();
  }

  syncFromVault() {
    if (!this.vault.unlocked) return;
    const defs = this.vault.listMachines();
    const wanted = new Set();
    for (const def of defs) {
      if (def.enabled === false) continue;
      wanted.add(def.id);
      const existing = this.machines.get(def.id);
      if (existing && JSON.stringify(existing.def) === JSON.stringify(def)) continue;
      if (existing) this.drop(def.id);
      this.add(new Machine(def, { resolveKey: (name) => this.vault.getKey(name), heard: this.heard }));
    }
    this.dropVaultMachines(wanted);
  }

  /** Machines from the vault, except those to `keep`. */
  dropVaultMachines(keep = new Set()) {
    for (const [id, m] of this.machines) if (id !== LOCAL_ID && m.kind !== 'remote' && !keep.has(id)) this.drop(id);
    this.scheduleChange();
  }

  drop(id) {
    this.machines.get(id)?.stop();
    this.machines.delete(id);
  }

  scheduleChange() {
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      this.emit('change');
    }, 100);
  }

  get(id) {
    return this.machines.get(id) ?? null;
  }

  list() {
    return [...this.machines.values()];
  }

  /** Find a machine by id or (case-insensitive) label. */
  findMachine(ref) {
    if (!ref) return null;
    const r = String(ref).toLowerCase();
    return this.machines.get(ref) ?? this.list().find((m) => m.label.toLowerCase() === r) ?? null;
  }

  /** Split "<machineId>/<threadId>"; `machine` is null unless it is connected, `thread` unless it is there. */
  locate(sessionId) {
    const id = String(sessionId ?? '');
    const slash = id.indexOf('/');
    const machine = this.get(id.slice(0, slash));
    const threadId = id.slice(slash + 1);
    return { machine: machine?.status === 'online' ? machine : null, threadId, thread: machine?.threads.get(threadId) ?? null };
  }

  /** A thread as the orchestrator, plans and tasks know it. */
  describe(machine, t) {
    const root = this.projectOf(machine.id, t.cwd);
    return {
      id: `${machine.id}/${t.id}`,
      machineId: machine.id,
      machine: machine.label,
      threadId: t.id,
      agent: t.agent ?? null,
      name: t.title ?? null,
      status: statusOf(t),
      cwd: t.cwd ?? null,
      root,
      project: folderName(root),
      branch: t.branch ?? null,
      model: t.model || null,
      error: t.error ?? null,
      settled: Boolean(t.settled),
      plan: t.proposed?.id ?? null, // its plan that waits for your approval
      parent: t.parent ? `${machine.id}/${t.parent}` : null,
      updated: t.updated ?? 0,
    };
  }

  /** Every thread, without the orchestrator's own. */
  sessions({ settled = true } = {}) {
    const out = [];
    for (const m of this.machines.values()) for (const t of m.threads.values()) if (!t.role && (settled || !t.settled)) out.push(this.describe(m, t));
    return out;
  }

  /** What the web UI shows: each machine with its threads, complete. */
  tree() {
    return this.list().map((m) => ({
      ...m.publicState(),
      outdated: m.status === 'online' && m.kind !== 'remote' && m.info.version !== HOST_VERSION,
      threads: [...m.threads.values()].map((t) => ({ ...t, id: `${m.id}/${t.id}`, threadId: t.id, machineId: m.id, project: this.projectOf(m.id, t.cwd), ...(t.parent ? { parent: `${m.id}/${t.parent}` } : {}) })),
    }));
  }

  /**
   * Resolve a reference: "<machineId>/<threadId>", "<machine label>/<title>",
   * or a unique title or thread id.
   */
  resolve(ref) {
    if (!ref || typeof ref !== 'string') throw new Error('Name a thread');
    const all = this.sessions();
    const exact = all.find((s) => s.id === ref);
    if (exact) return this.bind(exact);
    const same = (a, b) => String(a ?? '').toLowerCase() === b.toLowerCase();
    const slash = ref.indexOf('/');
    const machine = slash > 0 ? this.findMachine(ref.slice(0, slash)) : null;
    const rest = machine ? ref.slice(slash + 1) : ref;
    const hits = all.filter((s) => (!machine || s.machineId === machine.id) && (same(s.name, rest) || s.threadId === rest));
    if (hits.length === 1) return this.bind(hits[0]);
    if (hits.length) throw new Error(`"${ref}" is ambiguous: ${hits.map((s) => s.id).join(', ')}`);
    throw new Error(`No thread matches "${ref}". List the threads to see their ids.`);
  }

  bind(session) {
    const machine = this.machines.get(session.machineId);
    if (!machine || machine.status !== 'online') throw new Error(tr('{machine} is not connected.', { machine: session.machine }));
    return { session, machine, thread: machine.threads.get(session.threadId) };
  }

  /**
   * Your answer to an ask or a plan: `send()` hands it to the host. 'answered'
   * says so; until then the ask is in `answering`, though its thread may
   * already have let go of it.
   */
  async answer(id, reply, send) {
    this.answering.add(id);
    try {
      const res = await send();
      this.emit('answered', { id, reply });
      return res;
    } finally {
      this.answering.delete(id);
      this.scheduleChange(); // one that failed may be gone all the same
    }
  }

  /** Everything that waits for you: open questions and approvals of all threads. */
  asks() {
    const out = [];
    for (const m of this.machines.values()) for (const t of m.threads.values()) for (const item of t.asks ?? []) out.push({ session: this.describe(m, t), item, role: t.role ?? null });
    return out;
  }

  summary(sessions = this.sessions({ settled: false })) {
    const count = (st) => sessions.filter((s) => s.status === st).length;
    return { machines: this.list().length, online: this.list().filter((m) => m.status === 'online').length, agents: sessions.length, working: count('working'), blocked: count('blocked'), done: count('done'), idle: count('idle') };
  }

  stopAll() {
    clearInterval(this.remotesTimer);
    clearTimeout(this.changeTimer);
    for (const m of this.machines.values()) m.stop();
    log.info('stopped');
  }
}

export const folderName = (cwd) => String(cwd ?? '').split('/').filter(Boolean).pop() ?? '/';
