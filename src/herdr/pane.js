// Small herdr pane operations shared by the orchestrator and the question reader.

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

/** A new shell pane: a tab in the workspace of that name, else a new workspace. Returns its id. */
export async function openPane(machine, { workspaceLabel, cwd, tabLabel, env = {} }) {
  const ws = machine.snapshot.workspaces.find((w) => w.label === workspaceLabel);
  const more = Object.keys(env).length ? { env } : {};
  const res = ws
    ? await machine.call('tab.create', { workspace_id: ws.workspace_id, cwd, label: tabLabel, focus: false, ...more })
    : await machine.call('workspace.create', { cwd, label: workspaceLabel, focus: false, ...more });
  return res.root_pane.pane_id;
}
