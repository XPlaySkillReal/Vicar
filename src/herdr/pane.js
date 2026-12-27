// Small herdr pane operations shared by the orchestrator and the question reader.

import { setTimeout as sleep } from 'node:timers/promises';

/** The agent status in a pane, or undefined when herdr cannot say. */
export async function agentStatus(machine, paneId) {
  const res = await machine.call('agent.get', { target: paneId }).catch(() => null);
  return res?.agent?.agent_status;
}

/** Text of a pane, or '' when it cannot be read. `agent` reads through agent.read. */
export async function readPane(machine, paneId, { agent = false, ...params }) {
  try {
    const res = agent
      ? await machine.call('agent.read', { target: paneId, ...params })
      : await machine.call('pane.read', { pane_id: paneId, ...params });
    return res.read?.text ?? '';
  } catch {
    return '';
  }
}

/** The visible screen as { text, ansi }, or only the `formats` asked for. Throws when it cannot be read. */
export async function readScreen(machine, paneId, formats = ['text', 'ansi']) {
  const texts = await Promise.all(formats.map((format) => machine.call('pane.read', { pane_id: paneId, source: 'visible', format }).then((r) => r.read?.text ?? '')));
  return Object.fromEntries(formats.map((format, i) => [format, texts[i]]));
}

/**
 * Whether an agent draws on the whole screen, so herdr has no scrollback of
 * it. Asked for it all the same, herdr scrolls through the agent's own screen:
 * up to 5 seconds for Claude Code, and nobody can open that terminal
 * meanwhile. What must be quick reads only the visible screen then.
 */
export async function isFullScreen(machine, paneId) {
  const pane = (await machine.call('pane.get', { pane_id: paneId }).catch(() => null))?.pane;
  return Boolean(pane?.agent && pane.scroll?.max_offset_from_bottom === 0);
}

/** Type a prompt into an agent, or a command into a plain shell. */
export function sendText(machine, paneId, text, { agent }) {
  return agent ? machine.call('agent.prompt', { target: paneId, text }) : machine.call('pane.send_input', { pane_id: paneId, text, keys: ['enter'] });
}

/**
 * Close a session's pane and forget what waits for it. A copy of the project
 * Vicar made for it (worktrees.js) goes too, if nothing is lost with it and
 * `keepCopy` is not set; what became of it is the answer.
 */
export async function closeSession({ machine, paneId, id }, { later, tasks, questions, worktrees, keepCopy = false }) {
  const copy = worktrees && copyOf({ machine, paneId }, worktrees);
  await machine.call('pane.close', { pane_id: paneId });
  later?.drop(id);
  tasks?.closed(id);
  questions?.clear(id);
  await machine.refresh().catch(() => {});
  if (!copy || keepCopy) return null;
  await sleep(800); // its processes are ending
  return worktrees.remove(machine, copy).catch((err) => ({ path: copy.path, name: copy.branch, removed: false, branch: 'kept', why: err.message }));
}

/** The copy of the project a pane works in, unless another pane is in it as well. */
export function copyOf({ machine, paneId }, worktrees) {
  const { panes, agents } = machine.snapshot;
  const all = [...panes, ...agents];
  const at = (p) => [p.cwd, p.foreground_cwd].map((dir) => dir && worktrees.of(machine.id, dir)).find(Boolean) ?? null;
  const copy = all.filter((p) => p.pane_id === paneId).map(at).find(Boolean) ?? null;
  return copy && !all.some((p) => p.pane_id !== paneId && at(p) === copy) ? copy : null;
}

/** A new shell pane: a tab in the workspace of that name, else a new workspace. Returns its id. */
export async function openPane(machine, { workspaceLabel, cwd, tabLabel, env = {} }) {
  const ws = machine.snapshot.workspaces.find((w) => w.label === workspaceLabel);
  const more = Object.keys(env).length ? { env } : {};
  const res = ws
    ? await machine.call('tab.create', { workspace_id: ws.workspace_id, cwd, label: tabLabel, focus: false, ...more })
    : await machine.call('workspace.create', { cwd, label: workspaceLabel, focus: false, ...more });
  return res.root_pane.pane_id;
}
