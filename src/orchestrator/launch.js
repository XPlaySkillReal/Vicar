// Starting agents in herdr panes and handing them their first message: shared
// by the orchestrator's own agent (brain.js) and the agents it starts for the
// user (tools.js).
//
// herdr reports a start as soon as it has typed the command, so a missing
// program only shows up as "command not found" in the pane, and an agent that
// looks idle may still drop the very first message while its UI settles.

import { setTimeout as sleep } from 'node:timers/promises';
import { agentStatus, readPane } from '../herdr/pane.js';
import { harnessBin, harnessLabel } from './harnesses.js';
import { tr, trError } from '../../web/js/i18n.js';
import { logger } from '../log.js';

const log = logger('launch');

const NOT_FOUND = /command not found|not recognized as (an internal|the name)|No such file or directory|not found in PATH|: not found/i;

export class NotInstalledError extends Error {}

/** `agent.start` in a fresh shell pane, retried while the shell is still coming up. */
export async function startInPane(machine, { name, kind, paneId, args = [] }) {
  let lastErr;
  for (let attempt = 0; attempt < 8; attempt++) {
    await sleep(attempt === 0 ? 500 : 700);
    try {
      await machine.call('agent.start', { name, kind, pane_id: paneId, args, timeout_ms: 60000 }, { timeoutMs: 70000 });
      return;
    } catch (err) {
      lastErr = err;
      if (err.code === 'agent_not_ready') return; // a startup screen; the caller looks at it
      if (!/not available|prompt|foreground|busy|not ready|shell/i.test(err.message)) break;
    }
  }
  throw trError(() => tr('Could not start {agent} on {machine}: {error}', { agent: harnessLabel(kind), machine: machine.label, error: lastErr?.message ?? tr('unknown error') }));
}

/**
 * Wait until a just-started agent takes input. Resolves 'idle' | 'done' |
 * 'blocked' (a startup question). Throws NotInstalledError when the shell
 * could not find the program.
 */
export async function waitForAgent(machine, paneId, kind, { timeoutMs = 90000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  let checked = 0;
  while (Date.now() < deadline) {
    const st = await agentStatus(machine, paneId);
    if (st === 'idle' || st === 'done' || st === 'blocked') return st;
    // Not recognised yet: has the shell complained about the command?
    if (Date.now() - started > 1500 && Date.now() - checked > 2500) {
      checked = Date.now();
      const text = await paneTail(machine, paneId);
      const bin = harnessBin(kind);
      if (NOT_FOUND.test(text) && text.includes(bin)) {
        const say = () => tr('{agent} is not installed on {machine} (there is no "{bin}" command).', { agent: harnessLabel(kind), machine: machine.label, bin });
        throw Object.assign(new NotInstalledError(say()), { translate: say });
      }
    }
    await sleep(700);
  }
  throw trError(() => tr('{agent} did not get ready on {machine}. Open its session to see why.', { agent: harnessLabel(kind), machine: machine.label }));
}

/**
 * Wait until an agent Vicar just started takes input, answering "yes" to its
 * "do you trust this folder?" question about `dir`: the orchestrator's own
 * folder, or the folder you asked Vicar to start an agent in. (Claude Code
 * asks this on every start in your home folder.) Resolves like waitForAgent;
 * 'blocked' means some other startup screen (a sign-in, say).
 */
export async function readyAfterTrust(machine, paneId, kind, dir, { timeoutMs } = {}) {
  for (let answered = 0; ; answered++) {
    const st = await waitForAgent(machine, paneId, kind, { timeoutMs });
    if (st !== 'blocked' || answered >= 2) return st;
    const keys = trustKeys(await readPane(machine, paneId, { agent: true, source: 'visible' }), dir);
    if (!keys) return st;
    await machine.call('agent.send_keys', { target: paneId, keys });
    log.info(`${harnessLabel(kind)} asked whether to trust ${dir}: yes`);
    await sleep(1500);
  }
}

/**
 * Keys that pick the "yes, trust" option of a folder-trust question, if the
 * screen shows one about the orchestrator's own folder. Otherwise null.
 */
export function trustKeys(screen, dir) {
  if (!/trust/i.test(screen)) return null;
  const base = String(dir).split(/[\\/]/).filter(Boolean).pop();
  if (!screen.includes(dir) && !(base && screen.includes(base)) && !/this (folder|directory|workspace|project)/i.test(screen)) return null;
  const lines = screen.split('\n');
  const MARK = /^(\s*)([❯›>▶➤●◉])\s+(\S.*?)\s*$/;
  // Try each highlighted line: the one inside the option list is the cursor.
  for (let h = 0; h < lines.length; h++) {
    const marked = lines[h].match(MARK);
    if (!marked) continue;
    const col = lines[h].indexOf(marked[3]);
    const optionAt = (i) => {
      const l = lines[i];
      if (l === undefined || !l.trim()) return null;
      const m = l.match(MARK);
      if (m) return m[3];
      return l.length - l.trimStart().length === col ? l.trim() : null;
    };
    let start = h;
    while (start > 0 && optionAt(start - 1) !== null) start--;
    let end = h;
    while (end < lines.length - 1 && optionAt(end + 1) !== null) end++;
    const options = [];
    for (let i = start; i <= end; i++) options.push(optionAt(i));
    if (options.length < 2) continue;
    const yes = options.findIndex((o) => /\b(yes|trust)\b/i.test(o) && !/\b(no|not|don'?t|exit|quit|parent|cancel)\b/i.test(o));
    if (yes < 0) continue;
    const delta = yes - (h - start);
    return [...Array(Math.abs(delta)).fill(delta > 0 ? 'down' : 'up'), 'enter'];
  }
  return null;
}

/**
 * agent.prompt that survives a message swallowed while the agent's UI was
 * still settling: herdr reports agent_prompt_stalled, and the text is either
 * gone (send it again) or still in the input box (press Enter).
 */
export async function promptAgent(machine, paneId, text, { wait, timeoutMs } = {}) {
  const params = { target: paneId, text, ...(wait ? { wait } : {}) };
  const opts = timeoutMs ? { timeoutMs } : undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      return await machine.call('agent.prompt', params, opts);
    } catch (err) {
      if (err.code !== 'agent_prompt_stalled' || attempt >= 2) throw err;
      await sleep(1500);
      const screen = await paneTail(machine, paneId, 'visible');
      const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 32);
      if (snippet && screen.replace(/\s+/g, ' ').includes(snippet)) {
        await machine.call('agent.send_keys', { target: paneId, keys: ['enter'] });
        if (!wait) return { type: 'agent_prompted' };
        return await settle(machine, paneId, wait.timeout_ms, opts);
      }
    }
  }
}

/** After pressing Enter ourselves: wait for the turn to start, then to settle. */
async function settle(machine, paneId, timeoutMs, opts) {
  const status = () => agentStatus(machine, paneId);
  let st;
  for (let i = 0; i < 12; i++) {
    st = await status();
    if (st === 'working' || st === 'blocked') break;
    await sleep(500);
  }
  if (st !== 'working' && st !== 'blocked') {
    throw Object.assign(new Error('The agent did not react to the message.'), { code: 'agent_prompt_stalled' });
  }
  if (st === 'working') await machine.call('agent.wait', { target: paneId, timeout_ms: timeoutMs }, opts);
  return { type: 'agent_prompted', agent: { agent_status: await status() } };
}

function paneTail(machine, paneId, source = 'recent') {
  return readPane(machine, paneId, { source, lines: 12 });
}
