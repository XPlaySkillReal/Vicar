// One herdr server (local or remote): keeps a live snapshot of its
// workspaces/tabs/panes/agents, reconnects on failure and reports agent
// status transitions (working -> done, -> blocked, ...).

import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { herdrRequest, herdrSubscribe } from './rpc.js';
import { readScreen } from './pane.js';
import { isDialog, parseQuestion } from './question.js';
import { createTransport } from './transports.js';
import { logger } from '../log.js';
import { tr } from '../../web/js/i18n.js';

const STRUCTURE_EVENTS = [
  'workspace.created', 'workspace.updated', 'workspace.renamed', 'workspace.closed', 'workspace.moved',
  'tab.created', 'tab.closed', 'tab.renamed', 'tab.moved',
  'pane.created', 'pane.closed', 'pane.updated', 'pane.exited', 'pane.moved', 'pane.agent_detected',
];

const EMPTY_SNAPSHOT = () => ({ workspaces: [], tabs: [], panes: [], agents: [] });
const MAX_ITEMS = 5000; // of a kind in a snapshot
const PROMPTS_KEPT = 30;
const DIALOG_SETTLE_MS = 400; // a dialog may be drawn a moment after the status flips

/**
 * The part of a snapshot Vicar can work with. It comes from another machine:
 * entries without an id, and fields that are no text where text belongs, are
 * left out rather than believed.
 */
function entries(list, id) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && typeof x === 'object' && typeof x[id] === 'string')
    .slice(0, MAX_ITEMS)
    .map((x) => {
      const out = { ...x };
      for (const k of TEXT_FIELDS) if (out[k] !== undefined && out[k] !== null && typeof out[k] !== 'string') delete out[k];
      return out;
    });
}
const TEXT_FIELDS = ['agent', 'agent_status', 'cwd', 'foreground_cwd', 'label', 'name', 'pane_id', 'tab_id', 'terminal_id', 'terminal_title', 'terminal_title_stripped', 'workspace_id'];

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
    this.all = EMPTY_SNAPSHOT();
    this.prompts = new Map(); // paneId -> what Vicar sent it, newest last
    // Panes showing a dialog herdr does not report as blocked (Antigravity
    // CLI's file edit approval): paneId -> herdr's own status meanwhile.
    this.dialogs = new Map();
    this.statusQueue = new Map(); // paneId -> status events being applied, in order
    this.stopped = true;
    this.transport = null;
    this.subs = [];
    this.statusPaneKey = '';
    this.statusGen = 0;
    this.refreshTimer = null;
    this.pollTimer = null;
    this.wake = null;
  }

  /** What herdr shows, without the panes that work on another machine (remotes.js). */
  get snapshot() {
    return this.panes ? this.panes.part(this.all, null) : this.all;
  }

  /** Every agent name herdr has given out here. */
  get agentNames() {
    return this.all.agents.map((a) => a.name).filter(Boolean);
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
      let transport = null;
      try {
        this.setStatus('connecting');
        transport = this.makeTransport();
        this.transport = transport;
        await transport.connect();
        const pong = await this.call('ping', {});
        this.info = { version: pong?.version, protocol: pong?.protocol, ...transport.describe() };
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
        if (this.transport !== transport) {
          sub.close();
          continue;
        }
        this.subs.push(sub);
        sub.closed.then(() => this.wake?.());
        this.pollTimer = setInterval(() => this.refresh().catch(() => {}), 20000);
        this.setStatus('online');
        this.log.info(`online (herdr ${pong?.version})`);
        backoff = 2000;
        await disconnected;
        if (!this.stopped) this.log.warn('connection lost');
      } catch (err) {
        if (this.stopped) break;
        // Asked to reconnect while still connecting: at once, and it is no error.
        if (transport && this.transport !== transport) continue;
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
    const snap = res?.snapshot ?? EMPTY_SNAPSHOT();
    const prev = new Map(this.all.agents.map((a) => [a.pane_id, a]));
    this.all = {
      workspaces: entries(snap.workspaces, 'workspace_id'),
      tabs: entries(snap.tabs, 'tab_id'),
      panes: entries(snap.panes, 'pane_id'),
      agents: entries(snap.agents, 'pane_id'),
    };
    this.panes?.prune(this.all.panes);
    for (const a of this.all.agents) {
      const before = prev.get(a.pane_id);
      // A status event still looking at the screen decides this one.
      if (before && this.statusQueue.has(a.pane_id)) {
        this.setAgentStatus(a, before.agent_status);
        continue;
      }
      const held = this.dialogs.get(a.pane_id);
      if (held !== undefined) {
        if (a.agent_status === held) this.setAgentStatus(a, 'blocked');
        else this.dialogs.delete(a.pane_id);
      }
      if (before && before.agent_status !== a.agent_status) this.emitTransition(a, before.agent_status, a.agent_status);
    }
    for (const id of [...this.dialogs.keys()]) if (!this.all.agents.some((a) => a.pane_id === id)) this.dialogs.delete(id);
    this.emit('change');
    await this.syncStatusSubscription();
  }

  setAgentStatus(agent, status) {
    agent.agent_status = status;
    const pane = this.all.panes.find((p) => p.pane_id === agent.pane_id);
    if (pane) pane.agent_status = status;
  }

  /** The dialog Vicar saw is gone: back to herdr's status. */
  clearDialog(paneId) {
    const held = this.dialogs.get(paneId);
    if (held === undefined) return;
    this.dialogs.delete(paneId);
    const agent = this.all.agents.find((a) => a.pane_id === paneId);
    if (!agent || agent.agent_status !== 'blocked') return;
    this.setAgentStatus(agent, held);
    this.emitTransition(agent, 'blocked', held);
    this.emit('change');
  }

  emitTransition(agent, from, to) {
    this.emit('agent-status', { machineId: this.id, paneId: agent.pane_id, agent, from, to });
  }

  /** herdr only reports status changes per pane, so subscribe for every agent pane. */
  async syncStatusSubscription() {
    if (!this.transport) return;
    const panes = this.all.agents.map((a) => a.pane_id).sort();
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
    const paneId = data.pane_id;
    const to = data.agent_status;
    if (typeof to !== 'string' || !to || !this.all.agents.some((a) => a.pane_id === paneId)) return this.scheduleRefresh();
    // One pane's events in order: a look at its screen may sit between them.
    const next = (this.statusQueue.get(paneId) ?? Promise.resolve()).then(() => this.applyStatus(paneId, to)).catch((err) => this.log.debug('status', err.message));
    this.statusQueue.set(paneId, next);
    next.finally(() => this.statusQueue.get(paneId) === next && this.statusQueue.delete(paneId));
    return next;
  }

  async applyStatus(paneId, to) {
    const find = () => this.all.agents.find((a) => a.pane_id === paneId);
    if (!find()) return;
    if (this.dialogs.has(paneId)) {
      if (this.dialogs.get(paneId) === to) return;
      this.dialogs.delete(paneId); // herdr moved on: its status counts again
    }
    if (find().agent_status === to) return;
    let shown = to;
    // Some agents draw a dialog while herdr calls them done or idle
    // (Antigravity CLI's file edit approval): look before saying so, and
    // show it as blocked until herdr's status moves on or the dialog is gone.
    if ((to === 'done' || to === 'idle') && this.transport) {
      await sleep(DIALOG_SETTLE_MS);
      if (await this.showsDialog(paneId)) {
        this.log.info(`${paneId} shows a dialog while herdr says ${to}`);
        this.dialogs.set(paneId, to);
        shown = 'blocked';
      }
    }
    const agent = find();
    if (!agent || agent.agent_status === shown) return;
    const from = agent.agent_status;
    this.setAgentStatus(agent, shown);
    this.emitTransition(agent, from, shown);
    this.emit('change');
  }

  /** Whether the bottom of a pane is a dialog (options, a highlight, key hints). */
  async showsDialog(paneId) {
    try {
      const { text, ansi } = await readScreen(this, paneId);
      return isDialog(parseQuestion(text, ansi));
    } catch {
      return false;
    }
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
