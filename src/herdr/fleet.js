// All herdr servers Vicar knows about, plus a flat, addressable view of the
// agent sessions running in them. A session id is "<machineId>/<paneId>".

import os from 'node:os';
import { EventEmitter } from 'node:events';
import { Machine } from './machine.js';
import { RemoteMachine, RemotePanes, RemovedMachine, listRemotes } from './remotes.js';
import { logger } from '../log.js';
import { tr } from '../../web/js/i18n.js';

const log = logger('fleet');
export const LOCAL_ID = 'local';
const REMOTES_MS = 3000; // `vicar remote add` is another process: look what it did

export class Fleet extends EventEmitter {
  constructor({ vault }) {
    super();
    this.vault = vault;
    this.machines = new Map();
    this.changeTimer = null;
    this.hidden = () => false;
    this.topicOf = () => null; // what a session is about (topic.js)
    this.unreadOf = () => false; // its last answer is unread (unread.js)
    this.since = new Map(); // session id -> when Vicar saw its status change
    vault.on('unlocked', () => this.syncFromVault());
    vault.on('machines', () => this.syncFromVault());
    vault.on('locked', () => this.dropVaultMachines());
  }

  /** Panes that are not "your sessions" (the orchestrator agent itself). */
  setHidden(fn) {
    this.hidden = fn;
  }

  start() {
    this.ensureLocal();
    this.syncRemotes();
    this.remotesTimer = setInterval(() => this.syncRemotes(), REMOTES_MS);
    this.remotesTimer.unref?.();
    if (this.vault.unlocked) this.syncFromVault();
  }

  ensureLocal() {
    if (this.machines.has(LOCAL_ID)) return;
    // VICAR_HERDR_SESSION picks a named herdr session, VICAR_HERDR_SOCKET a socket path.
    const { VICAR_HERDR_SESSION: session, VICAR_HERDR_SOCKET: socketPath } = process.env;
    const local = new Machine({ id: LOCAL_ID, label: os.hostname(), kind: 'local', session: session || undefined, socketPath: socketPath || undefined });
    local.panes = new RemotePanes();
    this.add(local);
  }

  /** Machines whose agents run here (remotes.js), as they are set up right now. */
  syncRemotes() {
    const local = this.machines.get(LOCAL_ID);
    const defs = new Map(listRemotes().map((d) => [d.id, d]));
    // Removed, but agents of it still run here: never out of sight.
    for (const p of local?.all.panes ?? []) {
      const id = local.panes.of(p);
      if (id && !defs.has(id)) defs.set(id, { id, label: tr('{name} (removed)', { name: id }), kind: 'remote', removed: true });
    }
    for (const [id, m] of this.machines) {
      if (m.kind !== 'remote' || JSON.stringify(defs.get(id)) === JSON.stringify(m.def)) continue;
      this.drop(id);
      this.scheduleChange();
    }
    for (const [id, def] of defs) if (!this.machines.has(id)) this.add(def.removed ? new RemovedMachine(def, { local }) : new RemoteMachine(def, { local }));
  }

  /** The machine a pane works on: `machine` itself, or one its agents reach from here. */
  ownerOf(machine, pane) {
    const id = machine.panes?.of(pane);
    return (id && this.machines.get(id)) || machine;
  }

  add(machine) {
    this.machines.set(machine.id, machine);
    machine.on('change', () => this.scheduleChange());
    machine.on('status', () => this.scheduleChange());
    machine.on('agent-status', (ev) => {
      if (this.hidden(machine.id, ev.agent.pane_id)) return;
      const session = this.describeAgent(this.ownerOf(machine, ev.agent), ev.agent);
      this.since.set(session.id, Date.now());
      this.emit('agent-status', { session, from: ev.from, to: ev.to });
    });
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
      this.add(new Machine(def, { resolveKey: (name) => this.vault.getKey(name) }));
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
    }, 150);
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

  /** Split "<machineId>/<paneId>"; `machine` is null unless it is connected. */
  locate(sessionId) {
    const slash = sessionId.indexOf('/');
    const machine = this.get(sessionId.slice(0, slash));
    return { machine: machine?.status === 'online' ? machine : null, paneId: sessionId.slice(slash + 1) };
  }

  describeAgent(machine, a) {
    const { workspaces, tabs } = machine.snapshot;
    const ws = workspaces.find((w) => w.workspace_id === a.workspace_id);
    const tab = tabs.find((t) => t.tab_id === a.tab_id);
    return {
      id: `${machine.id}/${a.pane_id}`,
      machineId: machine.id,
      machine: machine.label,
      paneId: a.pane_id,
      workspaceId: a.workspace_id,
      workspace: ws?.label ?? a.workspace_id,
      tabId: a.tab_id,
      tab: tab?.label ?? a.tab_id,
      agent: a.agent ?? null,
      name: a.name ?? null,
      status: a.agent_status ?? 'unknown',
      cwd: a.foreground_cwd ?? a.cwd ?? null,
      title: a.terminal_title_stripped ?? null,
      topic: this.topicOf(machine, a),
      focused: Boolean(a.focused),
    };
  }

  /** Every recognized agent on every online machine (without the orchestrator's own). */
  sessions({ includeHidden = false } = {}) {
    const out = [];
    for (const m of this.machines.values()) {
      for (const a of m.snapshot.agents) {
        if (!includeHidden && this.hidden(m.id, a.pane_id)) continue;
        out.push(this.describeAgent(m, a));
      }
    }
    return out;
  }

  /** Every pane (agents and plain shells), grouped per machine for the UI. */
  tree() {
    return this.list().map((m) => {
      const snap = m.snapshot;
      const agents = new Map(snap.agents.map((a) => [a.pane_id, a]));
      return {
        ...m.publicState(),
        workspaces: snap.workspaces.map((w) => ({
          id: w.workspace_id,
          label: w.label,
          status: w.agent_status,
          panes: snap.panes
            .filter((p) => p.workspace_id === w.workspace_id)
            .map((p) => {
              const a = agents.get(p.pane_id);
              return {
                id: `${m.id}/${p.pane_id}`,
                paneId: p.pane_id,
                tabId: p.tab_id,
                agent: a?.agent ?? p.agent ?? null,
                name: a?.name ?? null,
                status: a?.agent_status ?? p.agent_status ?? 'unknown',
                orchestrator: this.hidden(m.id, p.pane_id) || undefined,
                cwd: p.foreground_cwd ?? p.cwd ?? null,
                title: p.terminal_title_stripped ?? null,
                topic: a ? this.topicOf(m, a) : null,
                unread: (a && this.unreadOf(m, a)) || undefined,
                since: this.since.get(`${m.id}/${p.pane_id}`),
              };
            }),
        })),
      };
    });
  }

  /**
   * Resolve a session reference: "<machineId>/<paneId>", "<machine label>/<name|paneId>",
   * a unique agent name, or a unique pane id.
   */
  resolve(ref) {
    if (!ref || typeof ref !== 'string') throw new Error('A session reference is required');
    const all = this.sessions();
    const exact = all.find((s) => s.id === ref);
    if (exact) return this.bind(exact);
    const slash = ref.indexOf('/');
    if (slash > 0) {
      const machine = this.findMachine(ref.slice(0, slash));
      const rest = ref.slice(slash + 1);
      if (machine) {
        const hit = all.filter((s) => s.machineId === machine.id && (s.paneId === rest || s.name === rest));
        if (hit.length === 1) return this.bind(hit[0]);
      }
    }
    const byName = all.filter((s) => s.name && s.name.toLowerCase() === ref.toLowerCase());
    if (byName.length === 1) return this.bind(byName[0]);
    const byPane = all.filter((s) => s.paneId === ref);
    if (byPane.length === 1) return this.bind(byPane[0]);
    const candidates = [...byName, ...byPane].map((s) => s.id);
    if (candidates.length > 1) throw new Error(`"${ref}" is ambiguous: ${candidates.join(', ')}`);
    throw new Error(`No agent session matches "${ref}". Run "vicar sessions" to see current ids.`);
  }

  bind(session) {
    const machine = this.machines.get(session.machineId);
    if (!machine || machine.status !== 'online') throw new Error(`${session.machine} is not connected`);
    return { session, machine };
  }

  summary(sessions = this.sessions()) {
    const count = (st) => sessions.filter((s) => s.status === st).length;
    return {
      machines: this.list().length,
      online: this.list().filter((m) => m.status === 'online').length,
      agents: sessions.length,
      working: count('working'),
      blocked: count('blocked'),
      done: count('done'),
      idle: count('idle'),
    };
  }

  stopAll() {
    clearInterval(this.remotesTimer);
    for (const m of this.machines.values()) m.stop();
    log.info('stopped');
  }
}
