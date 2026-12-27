// The orchestrator's brain is an ordinary coding agent in a herdr pane:
// Claude Code, Codex, OpenCode, Antigravity, pi or any other agent herdr knows,
// signed in with the user's own account. Vicar starts it with herdr (agent
// "vicar" in a workspace called "Vicar"), types each message into it with
// agent.prompt and waits until herdr sees it settle. The agent acts through
// the `vicar` command in its shell and talks to the user with `vicar say`.
// If it forgets to, Vicar reads the answer from the pane instead.
//
// No adapter, SDK or API key is involved, so every agent works the same way,
// on the machine Vicar runs on or on any server connected over Vicar's SSH.

import { setTimeout as sleep } from 'node:timers/promises';
import { LOCAL_ID } from '../herdr/fleet.js';
import { agentStatus, openPane, readPane } from '../herdr/pane.js';
import { limitLine } from '../herdr/usage.js';
import { AGENT_KINDS, detectHarnesses, harnessArgs, harnessFiles, harnessLabel, isKnownKind, startOptions } from './harnesses.js';
import { promptAgent, readyAfterTrust, startInPane } from './launch.js';

export { trustKeys } from './launch.js';
import { instructions, primer } from './prompt.js';
import { logger } from '../log.js';
import { tr, trError } from '../../web/js/i18n.js';
import { withoutCompanion } from '../../web/js/chat-parse.js';

const log = logger('brain');
export const BRAIN_NAME = 'vicar';
const WORKSPACE_LABEL = 'Vicar';
const TURN_MS = 15 * 60 * 1000;
const READY_MS = 90 * 1000;
const POLL_MS = 1500;
const READ_LINES = 300;

const BLOCKED_TEXT = 'The orchestrator agent is waiting for an answer in its own terminal. Open it with the Terminal button and answer it.';
const APPROVAL_TEXT = 'I need your OK before I can go on. Answer the question shown here, or in my terminal; I continue as soon as you do.';

export class HerdrBrain {
  /**
   * @param {object} opts
   * @param {import('../config.js').Settings} opts.settings
   * @param {import('../herdr/fleet.js').Fleet} opts.fleet
   * @param {import('./bridge.js').ToolBridge} opts.bridge
   * @param {(machine) => object} opts.hostFor  LocalHost / RemoteHost for a machine
   */
  constructor({ settings, fleet, bridge, hostFor }) {
    this.settings = settings;
    this.fleet = fleet;
    this.bridge = bridge;
    this.hostFor = hostFor;
    this.state = null; // { machineId, paneId, kind, dir, cli, model }
    this.restartKey = null;
    this.langKey = null;
    this.token = null; // of the turn that runs, or ran last
    this.oldToken = null; // of the one before: its last command may still be under way
    this.primed = false;
    this.turns = 0;
    this.current = null; // { emit, said }
    this.starting = null;
  }

  config() {
    const o = this.settings.get().orchestrator;
    return { machine: o.machine || LOCAL_ID, agent: o.agent || 'auto', args: o.args || '', models: o.models ?? {}, language: o.language || 'English' };
  }

  /** "Claude Code on development" */
  label() {
    if (!this.state) return null;
    const m = this.fleet.get(this.state.machineId);
    return tr('{who} on {machine}', { who: harnessLabel(this.state.kind), machine: m?.label ?? this.state.machineId });
  }

  isOwnPane(machineId, paneId) {
    return Boolean(this.state) && this.state.machineId === machineId && this.state.paneId === paneId;
  }

  sessionId() {
    return this.state ? `${this.state.machineId}/${this.state.paneId}` : null;
  }

  turnCount() {
    return this.turns;
  }

  /** Make sure the agent runs (start it, or adopt the one from an earlier run). */
  ensure() {
    // The agent of the last conversation is still being closed: not that one.
    if (this.resetting) return this.resetting.then(() => this.ensure());
    this.starting ??= this.attach().finally(() => (this.starting = null));
    return this.starting;
  }

  /** The agent runs, but its machine's connection was replaced: its `vicar` command leads nowhere. */
  cutOff() {
    if (!this.state) return false;
    const machine = this.fleet.get(this.state.machineId);
    if (machine?.status !== 'online') return false;
    try {
      return Boolean(this.hostFor(machine).cutOff?.());
    } catch {
      return false;
    }
  }

  async attach() {
    const cfg = this.config();
    const machine = this.fleet.get(cfg.machine);
    if (!machine) throw trError(() => tr('The machine chosen for the orchestrator is gone. Pick another one in Settings → Orchestrator.'));
    if (machine.status !== 'online') {
      const { label, status, error } = machine;
      throw trError(() => `${tr('{machine} is {state}', { machine: label, state: tr(status === 'error' ? 'not reachable' : status) })}${error ? ` (${error})` : ''}.`);
    }
    const host = this.hostFor(machine);
    const dir = await host.workDir();
    const own = this.findOwn(machine, dir);
    const kind = cfg.agent === 'auto' ? await this.pickKind(machine, host, own) : cfg.agent;
    if (!isKnownKind(kind)) throw trError(() => tr('Vicar does not support "{kind}" as the orchestrator. Pick another agent in Settings → Orchestrator.', { kind }));
    const model = String(cfg.models[kind] ?? '').trim();
    const restartKey = JSON.stringify([machine.id, kind, cfg.args, model]);
    const langKey = cfg.language;

    if (this.state && own?.pane_id === this.state.paneId && own.agent === kind && this.restartKey === restartKey && this.langKey === langKey && !host.cutOff?.()) {
      return this.state;
    }

    // (Re)write the folder: instructions and a fresh token for `vicar`.
    this.newToken(this.live);
    const { cli } = await host.install({
      bridge: this.bridge,
      token: this.token,
      instructions: (c) => instructions({ cli: c, language: cfg.language }),
      files: (c) => harnessFiles(kind, c),
    });

    // Keep a running agent (its conversation survives a Vicar restart) unless
    // the user switched agent, machine or start options.
    const adopt = own && own.agent === kind && (this.restartKey === null || this.restartKey === restartKey);
    let paneId;
    if (adopt) {
      paneId = own.pane_id;
      if (this.state?.paneId !== paneId) {
        this.turns = 0;
        // Picked up from an earlier run of Vicar: its instructions may be new.
        this.adopted = true;
        this.primed = false;
      }
      if (this.langKey !== langKey) this.primed = false;
      log.info(`using the running ${harnessLabel(kind)} on ${machine.label} (${paneId})`);
    } else {
      if (own) await this.closePane(machine, own.pane_id);
      this.stopOld(machine);
      // The old agent is gone; if the new one fails to start, nothing runs.
      this.state = null;
      paneId = await this.startAgent(machine, kind, dir, cli, cfg.args, await startOptions(kind, { model }, () => host));
      this.turns = 0;
      this.primed = false;
      this.adopted = false;
      log.info(`started ${harnessLabel(kind)} on ${machine.label} (${paneId})`);
    }
    this.state = { machineId: machine.id, paneId, kind, dir, cli, model };
    this.restartKey = restartKey;
    this.langKey = langKey;
    return this.state;
  }

  /** A token for the `vicar` command that counts for `turn` only. */
  newToken(turn = null) {
    if (this.oldToken) this.bridge.revokeToken(this.oldToken);
    this.oldToken = this.token;
    this.token = this.bridge.issueToken(turn);
  }

  /** The agent named "vicar" in our folder on that machine, if it runs. */
  findOwn(machine, dir) {
    const a = machine.snapshot.agents.find((x) => x.name === BRAIN_NAME && isKnownKind(x.agent));
    if (!a) return null;
    if (a.cwd !== dir && a.foreground_cwd !== dir) {
      throw trError(() => tr('Another session on {machine} is already named "{name}". Rename it so Vicar can start its orchestrator there.', { machine: machine.label, name: BRAIN_NAME }));
    }
    return a;
  }

  /** If the orchestrator moved to another machine, close the old pane. */
  stopOld(machine) {
    if (!this.state || this.state.machineId === machine.id) return;
    const old = this.fleet.get(this.state.machineId);
    if (old?.status === 'online') this.closePane(old, this.state.paneId);
  }

  async closePane(machine, paneId) {
    await machine.call('pane.close', { pane_id: paneId }).catch((err) => log.debug('close failed', err.message));
    await machine.refresh().catch(() => {});
  }

  /** Automatic: the agent this machine already uses most, else the first installed one. */
  async pickKind(machine, host, own) {
    if (own?.agent) return own.agent;
    let found = null;
    try {
      found = await detectHarnesses(host);
    } catch (err) {
      log.debug('detection failed', err.message);
    }
    const counts = new Map();
    for (const a of machine.snapshot.agents) {
      if (isKnownKind(a.agent) && a.name !== BRAIN_NAME) counts.set(a.agent, (counts.get(a.agent) ?? 0) + 1);
    }
    const used = [...counts.entries()]
      .sort((x, y) => y[1] - x[1])
      .map(([k]) => k)
      .filter((k) => found?.get(k)?.signedIn !== false);
    if (used.length) return used[0];
    for (const k of AGENT_KINDS) {
      const f = found?.get(k);
      if (f?.installed && f.signedIn !== false) return k;
    }
    throw trError(
      () => tr('No coding agent found on {machine}. Install and sign in to Claude Code, Codex, OpenCode, Antigravity, pi or another agent there, or pick one in Settings → Orchestrator.', { machine: machine.label }),
    );
  }

  async startAgent(machine, kind, dir, cli, extra, start) {
    const paneId = await openPane(machine, { workspaceLabel: WORKSPACE_LABEL, cwd: dir, tabLabel: 'orchestrator', env: start.env });
    try {
      await startInPane(machine, { name: BRAIN_NAME, kind, paneId, args: [...start.args, ...harnessArgs(kind, cli, extra)] });
      await this.waitReady(machine, paneId, dir, kind);
    } catch (err) {
      await this.closePane(machine, paneId);
      throw err;
    }
    await machine.refresh().catch(() => {});
    // A fresh agent can look idle a moment before its input box takes text.
    await sleep(1500);
    return paneId;
  }

  /** Wait until the agent takes input; its "trust this folder?" question about our own folder is answered. */
  async waitReady(machine, paneId, dir, kind) {
    const st = await readyAfterTrust(machine, paneId, kind, dir, { timeoutMs: READY_MS });
    if (st === 'blocked') {
      throw trError(
        () => tr('{agent} is waiting at a startup screen on {machine} (a sign-in, perhaps). Open the Vicar workspace in herdr and finish it there, then send your message again.', { agent: harnessLabel(kind), machine: machine.label }),
      );
    }
  }

  status() {
    if (!this.state) return null;
    const m = this.fleet.get(this.state.machineId);
    return m?.snapshot.agents.find((a) => a.pane_id === this.state.paneId)?.agent_status ?? null;
  }

  read(machine, paneId) {
    return readPane(machine, paneId, { agent: true, source: 'recent_unwrapped', lines: READ_LINES });
  }

  /**
   * One message to the agent. Resolves when herdr sees it settle.
   * `quiet` turns (background jobs) never fall back to reading the screen.
   */
  async turn({ content, emit, signal, quiet = false, turn = null }) {
    const st = await this.ensure();
    const machine = this.fleet.get(st.machineId);
    let status = this.status();
    if (status === 'working') {
      await machine.call('agent.wait', { target: st.paneId, timeout_ms: 120000 }, { timeoutMs: 125000 }).catch(() => {});
      status = (await agentStatus(machine, st.paneId)) ?? status;
    }
    if (status === 'blocked') throw trError(() => tr(BLOCKED_TEXT));
    const before = quiet ? '' : await this.read(machine, st.paneId);
    const text = this.primed ? content : `${primer(st.dir, { adopted: this.adopted })}\n\n${content}`;
    if (signal?.aborted) return; // stopped before it got anything
    // Only now, when the turn before is over: its commands must not get this one's token.
    this.live = turn;
    this.newToken(turn);
    await this.hostFor(machine).writeToken({ bridge: this.bridge, token: this.token });
    this.current = { emit, said: false };
    const onAbort = () => machine.call('agent.send_keys', { target: st.paneId, keys: ['esc'] }).catch(() => {});
    signal?.addEventListener('abort', onAbort, { once: true });
    const deadline = Date.now() + TURN_MS;
    try {
      const res = await promptAgent(machine, st.paneId, text, { wait: { timeout_ms: TURN_MS }, timeoutMs: TURN_MS + 15000 });
      this.primed = true;
      this.adopted = false;
      this.turns += 1;
      let status = res?.agent?.agent_status;
      // The agent stopped at a question of its own (permission to run
      // something). The user answers it (in Vicar or its terminal); the turn goes on.
      let told = false;
      let waiting = false;
      const setWaiting = (w) => {
        if (w === waiting) return;
        waiting = w;
        this.onBlocked?.(w);
      };
      try {
        while (status === 'blocked' && !signal?.aborted) {
          if (quiet) {
            await machine.call('agent.send_keys', { target: st.paneId, keys: ['esc'] }).catch(() => {});
            return;
          }
          if (!told) {
            told = true;
            emit({ type: 'text', delta: tr(APPROVAL_TEXT), spoken: () => tr(APPROVAL_TEXT) });
            emit({ type: 'break' });
          }
          setWaiting(true);
          if (Date.now() > deadline) throw Object.assign(new Error('timeout'), { code: 'timeout' });
          await sleep(POLL_MS);
          status = (await agentStatus(machine, st.paneId)) ?? 'blocked';
          if (status !== 'blocked') setWaiting(false);
          if (status === 'working') {
            await machine.call('agent.wait', { target: st.paneId, timeout_ms: Math.max(1000, deadline - Date.now()) }, { timeoutMs: Math.max(1000, deadline - Date.now()) + 15000 });
            status = await agentStatus(machine, st.paneId);
          }
        }
      } finally {
        setWaiting(false);
      }
      if (!this.current.said && !quiet && !signal?.aborted) {
        const after = await this.read(machine, st.paneId);
        const reply = extractReply(before, after, text);
        const limit = reply ? null : limitLine(after);
        if (reply) emit({ type: 'text', delta: reply });
        else if (limit) throw trError(() => tr('The orchestrator itself is at its usage limit: “{text}”. Until it can go on, Vicar only shows what your agents report.', { text: limit }), { code: 'limited' });
        else {
          // Nothing on screen either: ask once for the spoken reply.
          await machine
            .call('agent.prompt', { target: st.paneId, text: `[Vicar] The user heard nothing. Tell them your answer now with: ${st.cli} say "<reply>"`, wait: { timeout_ms: 90000 } }, { timeoutMs: 100000 })
            .catch((err) => log.debug('nudge failed', err.message));
        }
      }
    } catch (err) {
      if (err.code === 'agent_blocked') throw trError(() => tr(BLOCKED_TEXT));
      if (err.code === 'agent_prompt_stalled') throw trError(() => tr('The orchestrator agent did not react to the message. Open its session in the Vicar workspace to check it.'));
      if (err.code === 'timeout') throw trError(() => tr('The orchestrator agent is still busy after 15 minutes.'));
      if (/not found|no (live )?agent|unknown (agent|target|pane)/i.test(err.message)) {
        this.state = null;
        throw trError(() => tr('The orchestrator agent was closed. It starts again with your next message.'));
      }
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.current = null;
      this.live = null;
    }
  }

  /** The agent ran `vicar say` during the current turn. */
  markSaid() {
    if (this.current) this.current.said = true;
  }

  /** New conversation: close the agent; the next message starts a fresh one. */
  reset() {
    let st = this.state;
    const forget = () => {
      this.state = null;
      this.restartKey = null;
      this.turns = 0;
      this.primed = false;
    };
    forget();
    const { starting } = this;
    const run = (async () => {
      if (starting) {
        // One that is just starting belongs to the old conversation, too.
        st = (await starting.catch(() => null)) ?? st;
        forget();
      }
      if (!st) return;
      const m = this.fleet.get(st.machineId);
      if (m?.status === 'online') await this.closePane(m, st.paneId);
    })().finally(() => {
      if (this.resetting === run) this.resetting = null;
    });
    this.resetting = run;
    return run;
  }

  /** Vicar is shutting down: the agent keeps running in herdr for next time. */
  dispose() {
    for (const t of [this.token, this.oldToken]) if (t) this.bridge.revokeToken(t);
    this.token = this.oldToken = null;
  }
}

// --- screen helpers ------------------------------------------------------------------

const CHROME = [
  /^[\s─━═│┃╹╻▀▄█▌▐┌┐└┘├┤┬┴┼╭╮╯╰╔╗╚╝║_-]*$/,
  /esc to (interrupt|cancel)|ctrl\+[a-z]|shift\+tab|for shortcuts|\/effort|auto mode|accept edits|bypass permissions/i,
  /\b\d[\d.,]*k?\s*tokens?\b|\(\d+%\)|context left/i,
  /^(✻|✳|✽|✶|·|\*)\s+\S.*\b(for|ing)\b.*\d+s/i,
  /^\(\d+ lines hidden\)/, // Claude Code leaves out the middle of a long message
  /^\+?\s*Thought:|^▣\s/,
  /^(Build|Plan)\s+·|·\s*\d+(\.\d+)?s$/, // OpenCode's mode and model line
];

/**
 * Best effort: the agent's answer from the pane, for agents that did not use
 * `vicar say`. Compares the screen before and after the message and keeps the
 * last paragraph of what is new, without our own message and the agent's UI.
 */
export function extractReply(before, after, sent = '') {
  const norm = (t) => String(t ?? '').replace(/\r/g, '').split('\n').map((l) => l.replace(/\s+$/, ''));
  const a = norm(withoutCompanion(after));
  const b = norm(withoutCompanion(before));
  let p = 0;
  while (p < a.length && p < b.length && a[p].trim() === b[p].trim()) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s].trim() === b[b.length - 1 - s].trim()) s++;
  const fresh = a.slice(p, a.length - s);
  const strip = (l) => l.replace(/^[\s│┃▌⎿⏺●•▣>❯›]+/, '').trim();
  const ours = new Set(norm(sent).map((l) => l.trim()).filter(Boolean));
  // The agent's own UI at the bottom (input box, status line) was there before, too.
  const ui = new Set(b.filter((l) => l.trim()).slice(-25).map(strip).filter(Boolean));
  const paragraphs = [[]];
  for (const raw of fresh) {
    const line = strip(raw);
    if (!line) {
      if (paragraphs.at(-1).length) paragraphs.push([]);
      continue;
    }
    const chrome = CHROME.some((re) => re.test(line) || re.test(raw.trim()));
    if (chrome || ui.has(line) || ours.has(raw.trim()) || ours.has(line) || /^\$\s|\bvicar\s+(say|send|read|sessions|start|wait)\b/.test(line)) continue;
    paragraphs.at(-1).push(line);
  }
  // Our message wraps on the screen, so a line of it is found by its letters.
  const key = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const sentKey = key(sent);
  const echo = (t) => key(t).length >= 8 && sentKey.includes(key(t));
  const last = paragraphs.filter((x) => x.length && !limitLine(x.join(' ')) && !echo(x.join(' '))).at(-1);
  if (!last) return '';
  const text = last.join(' ').replace(/\s+/g, ' ').trim();
  return text.length > 700 ? text.slice(0, 700).replace(/\s+\S*$/, '') + '…' : text;
}
