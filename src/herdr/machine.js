// One herdr server (local or remote): keeps a live snapshot of its
// workspaces/tabs/panes/agents, reconnects on failure and reports agent
// status transitions (working -> done, -> blocked, ...).

import { EventEmitter } from 'node:events';
import { herdrRequest, herdrSubscribe } from './rpc.js';
import { createTransport } from './transports.js';
import { logger } from '../log.js';
import { tr } from '../../web/js/i18n.js';

const STRUCTURE_EVENTS = [
  'workspace.created', 'workspace.updated', 'workspace.renamed', 'workspace.closed', 'workspace.moved',
  'tab.created', 'tab.closed', 'tab.renamed', 'tab.moved',
  'pane.created', 'pane.closed', 'pane.updated', 'pane.exited', 'pane.moved', 'pane.agent_detected',
];

const EMPTY_SNAPSHOT = () => ({ workspaces: [], tabs: [], panes: [], agents: [] });
const PROMPTS_KEPT = 30;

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
    this.prompts = new Map(); // paneId -> what Vicar sent it, newest last
    this.stopped = true;
    this.transport = null;
    this.subs = [];
    this.statusPaneKey = '';
    this.statusGen = 0;
    this.refreshTimer = null;
    this.pollTimer = null;
    this.wake = null;
  }

  makeTransport() {
    return createTransport(this.def, { resolveKey: this.resolveKey });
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
    this.statusGen += 1;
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
        const transport = this.makeTransport();
        this.transport = transport;
        await transport.connect();
        const pong = await this.call('ping', {});
        this.info = { version: pong.version, protocol: pong.protocol, ...transport.describe() };
        await this.refresh();
        // Stopped or reconnected meanwhile (teardown dropped this transport): start over.
        if (this.transport !== transport) continue;
        disconnected = new Promise((resolve) => {
          this.wake = resolve;
          transport.once('close', resolve);
        });
        const sub = await herdrSubscribe(
          () => transport.open(),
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
      if (this.status === 'online') this.setStatus('offline', tr('Connection lost, reconnecting'));
      await new Promise((resolve) => {
        this.wake = resolve;
        setTimeout(resolve, backoff);
      });
      backoff = Math.min(backoff * 2, 60000);
    }
  }

  async call(method, params = {}, opts) {
    if (!this.transport) throw new Error(`${this.label} is not connected`);
    // Noted first: a prompt that waits for the turn returns only after it.
    if (method === 'agent.prompt' && typeof params.text === 'string') this.notePrompt(params.target, params.text);
    return herdrRequest(() => this.transport.open(), method, params, opts);
  }

  /**
   * What Vicar sent an agent, newest last: the session view finds these on
   * the screen and shows them as your messages, whatever the agent draws.
   */
  notePrompt(paneId, text) {
    if (!paneId || !text.trim()) return;
    const list = this.prompts.get(paneId) ?? [];
    if (list.at(-1) !== text) list.push(text);
    if (list.length > PROMPTS_KEPT) list.shift();
    this.prompts.set(paneId, list);
  }

  promptsFor(paneId) {
    return this.prompts.get(paneId) ?? [];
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
    const gen = ++this.statusGen;
    if (!panes.length) return;
    try {
      const sub = await herdrSubscribe(
        () => this.transport.open(),
        panes.map((pane_id) => ({ type: 'pane.agent_status_changed', pane_id })),
        (event, data) => this.onStatusEvent(data),
      );
      if (gen === this.statusGen) this.statusSub = sub;
      else sub.close();
    } catch (err) {
      if (gen === this.statusGen) this.statusPaneKey = '';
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
