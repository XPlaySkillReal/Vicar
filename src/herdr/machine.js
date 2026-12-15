// One herdr server (local or remote): keeps a live snapshot of its
// workspaces/tabs/panes/agents, reconnects on failure and reports agent
// status transitions (working -> done, -> blocked, ...).

import { EventEmitter } from 'node:events';
import { herdrRequest, herdrSubscribe } from './rpc.js';
import { LocalTransport, OpenSshTransport, SshTransport } from './transports.js';
import { logger } from '../log.js';

const STRUCTURE_EVENTS = [
  'workspace.created', 'workspace.updated', 'workspace.renamed', 'workspace.closed', 'workspace.moved',
  'tab.created', 'tab.closed', 'tab.renamed', 'tab.moved',
  'pane.created', 'pane.closed', 'pane.updated', 'pane.exited', 'pane.moved', 'pane.agent_detected',
];

const EMPTY_SNAPSHOT = () => ({ workspaces: [], tabs: [], panes: [], agents: [] });

export class Machine extends EventEmitter {
  /**
   * @param {object} def  { id, label, kind: 'local'|'ssh'|'openssh', ...transport options }
   */
  constructor(def, { resolveKey } = {}) {
    super();
    this.def = def;
    this.id = def.id;
    this.label = def.label;
    this.kind = def.kind;
    this.resolveKey = resolveKey;
    this.log = logger(`machine:${def.label}`);
    this.status = 'idle';
    this.error = null;
    this.errorCode = null;
    this.info = {};
    this.snapshot = EMPTY_SNAPSHOT();
    this.stopped = true;
    this.transport = null;
    this.subs = [];
    this.statusPaneKey = '';
    this.refreshTimer = null;
    this.pollTimer = null;
    this.wake = null;
  }

  makeTransport() {
    if (this.kind === 'local') return new LocalTransport(this.def);
    if (this.kind === 'ssh') return new SshTransport(this.def, { resolveKey: this.resolveKey });
    if (this.kind === 'openssh') return new OpenSshTransport(this.def, this.id);
    throw new Error(`Unknown machine kind ${this.kind}`);
  }

  setStatus(status, error = null, code = null) {
    const changed = this.status !== status || this.error !== error;
    this.status = status;
    this.error = error;
    this.errorCode = code;
    if (changed) this.emit('status', this.publicState());
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.loop();
  }

  async stop() {
    this.stopped = true;
    this.teardown();
    this.wake?.();
    this.setStatus('idle');
  }

  /** Reconnect now (e.g. after the user trusted a host key or edited the machine). */
  kick() {
    this.teardown();
    this.wake?.();
  }

  teardown() {
    for (const s of this.subs) s.close();
    this.subs = [];
    this.statusSub?.close();
    this.statusSub = null;
    this.statusPaneKey = '';
    clearInterval(this.pollTimer);
    clearTimeout(this.refreshTimer);
    this.transport?.close();
    this.transport = null;
  }

  async loop() {
    let backoff = 2000;
    while (!this.stopped) {
      let disconnected;
      try {
        this.setStatus('connecting');
        this.transport = this.makeTransport();
        await this.transport.connect();
        const pong = await this.call('ping', {});
        this.info = { version: pong.version, protocol: pong.protocol, ...this.transport.describe() };
        await this.refresh();
        disconnected = new Promise((resolve) => {
          this.wake = resolve;
          this.transport.once('close', resolve);
        });
        const sub = await herdrSubscribe(
          () => this.transport.open(),
          STRUCTURE_EVENTS.map((type) => ({ type })),
          () => this.scheduleRefresh(),
        );
        this.subs.push(sub);
        sub.closed.then(() => this.wake?.());
        this.pollTimer = setInterval(() => this.refresh().catch(() => {}), 20000);
        this.setStatus('online');
        this.log.info(`online (herdr ${pong.version})`);
        backoff = 2000;
        await disconnected;
        if (!this.stopped) this.log.warn('connection lost');
      } catch (err) {
        if (this.stopped) break;
        const code = err.code ?? null;
        if (err.fingerprint) this.lastSeenHostKey = err.fingerprint;
        this.setStatus('error', err.message, code);
        this.log.warn(err.message);
        // An untrusted/changed host key needs the user; don't hammer the host.
        if (code === 'HOSTKEY_UNTRUSTED' || code === 'HOSTKEY_MISMATCH') backoff = 5 * 60 * 1000;
      }
      this.teardown();
      if (this.stopped) break;
      if (this.status === 'online') this.setStatus('offline', 'Connection lost, reconnecting');
      await new Promise((resolve) => {
        this.wake = resolve;
        setTimeout(resolve, backoff);
      });
      backoff = Math.min(backoff * 2, 60000);
    }
  }

  async call(method, params = {}, opts) {
    if (!this.transport) throw new Error(`${this.label} is not connected`);
    return herdrRequest(() => this.transport.open(), method, params, opts);
  }

  scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.refresh().catch((err) => this.log.debug('refresh failed', err.message)), 250);
  }

  async refresh() {
    const res = await this.call('session.snapshot', {});
    const snap = res.snapshot ?? EMPTY_SNAPSHOT();
    const prev = new Map(this.snapshot.agents.map((a) => [a.pane_id, a]));
    this.snapshot = {
      workspaces: snap.workspaces ?? [],
      tabs: snap.tabs ?? [],
      panes: snap.panes ?? [],
      agents: snap.agents ?? [],
    };
    for (const a of this.snapshot.agents) {
      const before = prev.get(a.pane_id);
      if (before && before.agent_status !== a.agent_status) this.emitTransition(a, before.agent_status, a.agent_status);
    }
    this.emit('change');
    await this.syncStatusSubscription();
  }

  emitTransition(agent, from, to) {
    this.emit('agent-status', { machineId: this.id, paneId: agent.pane_id, agent, from, to });
  }

  /** herdr only reports status changes per pane, so subscribe for every agent pane. */
  async syncStatusSubscription() {
    if (!this.transport) return;
    const panes = this.snapshot.agents.map((a) => a.pane_id).sort();
    const key = panes.join(',');
    if (key === this.statusPaneKey) return;
    this.statusSub?.close();
    this.statusSub = null;
    this.statusPaneKey = key;
    if (!panes.length) return;
    try {
      this.statusSub = await herdrSubscribe(
        () => this.transport.open(),
        panes.map((pane_id) => ({ type: 'pane.agent_status_changed', pane_id })),
        (event, data) => this.onStatusEvent(data),
      );
    } catch (err) {
      this.statusPaneKey = '';
      this.log.debug('status subscription failed', err.message);
    }
  }

  onStatusEvent(data) {
    const agent = this.snapshot.agents.find((a) => a.pane_id === data.pane_id);
    if (!agent || !data.agent_status) return this.scheduleRefresh();
    const from = agent.agent_status;
    if (from === data.agent_status) return;
    agent.agent_status = data.agent_status;
    const pane = this.snapshot.panes.find((p) => p.pane_id === data.pane_id);
    if (pane) pane.agent_status = data.agent_status;
    this.emitTransition(agent, from, data.agent_status);
    this.emit('change');
  }

  publicState() {
    return {
      id: this.id,
      label: this.label,
      kind: this.kind,
      status: this.status,
      error: this.error,
      errorCode: this.errorCode,
      version: this.info.version ?? null,
      seenHostKey: this.lastSeenHostKey ?? null,
    };
  }
}
