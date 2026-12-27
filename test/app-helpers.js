// The whole server against a fake herdr, over real HTTP. Sets VICAR_* itself,
// so import it before any Vicar module (every test file is its own process).

import fs from 'node:fs';
import path from 'node:path';
import { fakeHerdr, tempDir } from './helpers.js';

export const dir = tempDir();
Object.assign(process.env, {
  VICAR_DATA_DIR: path.join(dir, 'data'),
  VICAR_BRAIN_DIR: path.join(dir, 'brain'),
  VICAR_HERDR_SOCKET: path.join(dir, 'herdr.sock'),
  CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
  VICAR_LOG_LEVEL: 'error',
  VICAR_TLS: 'off',
  VICAR_HOST: '127.0.0.1',
  VICAR_PORT: '0',
  // A page that connects would download and load the voice, about 1 GB of RAM.
  VICAR_SPEECH_MODELS: 'off',
});
export const PASSWORD = 'a password for tests';

/** Two agents in one workspace; what Vicar sends them is kept in `calls`. */
export function herdrWorld({ cwd = dir } = {}) {
  const agent = (n, over) => ({ pane_id: `w1:p${n}`, workspace_id: 'w1', tab_id: 'w1:t1', agent_status: 'idle', state_change_seq: 1, cwd, ...over });
  const world = {
    agents: [agent(1, { name: 'api', agent: 'claude' }), agent(2, { name: 'web', agent: 'codex' })],
    panes: [1, 2].map((n) => ({ pane_id: `w1:p${n}`, workspace_id: 'w1', tab_id: 'w1:t1', cwd })),
    workspaces: [{ workspace_id: 'w1', label: 'shop', agent_status: 'idle' }],
    screens: new Map([['w1:p1', '● Hello from Claude.\n\n❯ \n'], ['w1:p2', '• Hello from Codex.\n']]),
    calls: [],
  };
  const find = (t) => world.agents.find((a) => a.pane_id === t || a.name === t);
  const read = ({ pane_id, target }) => ({ read: { text: world.screens.get(pane_id ?? find(target)?.pane_id) ?? '' } });
  const note = (method, result = () => ({ type: 'ok' })) => (params) => {
    world.calls.push([method, params]);
    return result(params);
  };
  world.handlers = {
    ping: () => ({ version: '0.9.5', protocol: 22 }),
    'session.snapshot': () => ({ snapshot: { workspaces: world.workspaces, tabs: [], panes: world.panes, agents: world.agents } }),
    'pane.read': read,
    'agent.read': read,
    'agent.get': ({ target }) => ({ agent: find(target) }),
    'agent.prompt': note('agent.prompt', ({ target }) => ({ agent: find(target) })),
    'agent.send_keys': note('agent.send_keys'),
    'pane.send_input': note('pane.send_input'),
    'pane.send_keys': note('pane.send_keys'),
    'pane.focus': note('pane.focus'),
    'pane.close': note('pane.close', ({ pane_id }) => {
      world.panes = world.panes.filter((p) => p.pane_id !== pane_id);
      world.agents = world.agents.filter((a) => a.pane_id !== pane_id);
      return { type: 'ok' };
    }),
    'workspace.create': note('workspace.create', ({ cwd: folder, label }) => {
      const id = `w${world.workspaces.length + 1}`;
      world.workspaces.push({ workspace_id: id, label, agent_status: 'idle' });
      world.panes.push({ pane_id: `${id}:p1`, workspace_id: id, tab_id: `${id}:t1`, cwd: folder });
      return { workspace: { workspace_id: id }, root_pane: { pane_id: `${id}:p1` } };
    }),
    'agent.start': note('agent.start', ({ name, kind, pane_id }) => {
      const pane = world.panes.find((p) => p.pane_id === pane_id);
      const a = { ...agent(0, { name, agent: kind }), pane_id, workspace_id: pane.workspace_id, tab_id: pane.tab_id, cwd: pane.cwd };
      world.agents.push(a);
      return { agent: a };
    }),
  };
  /** An agent's status changes, as herdr reports it. */
  world.status = (paneId, to) => {
    const a = find(paneId);
    a.agent_status = to;
    a.state_change_seq += 1;
    world.herdr.emit('pane.agent_status_changed', { pane_id: paneId, agent_status: to });
  };
  return world;
}

/** What the page asks for before the first password. */
export const setupCode = () => {
  try {
    return fs.readFileSync(path.join(process.env.VICAR_DATA_DIR, 'setup-code'), 'utf8').trim();
  } catch {
    return null;
  }
};

export async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`gave up waiting for ${fn}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Start Vicar; `api(method, path, body)` is signed in and gives { status, body }. */
export async function startVicar(world = herdrWorld(), { brain = false } = {}) {
  world.herdr ??= await fakeHerdr(process.env.VICAR_HERDR_SOCKET, world.handlers);
  const { createApp } = await import('../src/app.js');
  const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');
  // Its agent would type into the fake herdr; most tests want it quiet.
  if (!brain) Orchestrator.prototype.startBrain = () => {};
  const app = await createApp();
  const { server } = await app.listen();
  const url = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const api = async (method, p, body, headers = {}) => {
    const res = await fetch(url + p, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const signIn = async () => {
    const { setup } = (await api('GET', '/api/status')).body;
    await api('POST', setup ? '/api/login' : '/api/setup', { password: PASSWORD, code: setupCode() });
    await until(async () => (await api('GET', '/api/bootstrap')).body.fleet.summary.online === 1);
  };
  const stop = async () => {
    await app.shutdown();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  };
  return { app, world, url, api, signIn, stop, cookie: () => cookie };
}

export async function cleanUp(world) {
  await world.herdr?.close();
}
