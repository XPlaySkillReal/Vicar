// Starting agents in herdr panes and handing them their first message: shared
// by the orchestrator's own agent (brain.js) and the agents it starts for the
// user (tools.js).
//
// herdr reports a start as soon as it has typed the command, so a missing
// program only shows up as "command not found" in the pane, and an agent that
// looks idle may still drop the very first message while its UI settles.

import { harnessBin, harnessLabel } from './harnesses.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
  throw new Error(`Could not start ${harnessLabel(kind)} on ${machine.label}: ${lastErr?.message ?? 'unknown error'}`);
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
    const a = (await machine.call('agent.get', { target: paneId }).catch(() => null))?.agent;
    const st = a?.agent_status;
    if (st === 'idle' || st === 'done' || st === 'blocked') return st;
    // Not recognised yet: has the shell complained about the command?
    if (Date.now() - started > 1500 && Date.now() - checked > 2500) {
      checked = Date.now();
      const text = await paneTail(machine, paneId);
      const bin = harnessBin(kind);
      if (NOT_FOUND.test(text) && text.includes(bin)) {
        throw new NotInstalledError(`${harnessLabel(kind)} is not installed on ${machine.label} (there is no "${bin}" command).`);
      }
    }
    await sleep(700);
  }
  throw new Error(`${harnessLabel(kind)} did not get ready on ${machine.label}. Open its session to see why.`);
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
  const status = async () => (await machine.call('agent.get', { target: paneId }).catch(() => null))?.agent?.agent_status;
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

async function paneTail(machine, paneId, source = 'recent') {
  try {
    const res = await machine.call('pane.read', { pane_id: paneId, source, lines: 12 });
    return res.read?.text ?? '';
  } catch {
    return '';
  }
}
