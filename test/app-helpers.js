// The whole server with a host whose agents are fake ones, over real HTTP. Sets VICAR_* itself,
// so import it before any Vicar module (every test file is its own process).

import fs from 'node:fs';
import path from 'node:path';
import { fakeAgents } from './fake-agent.js';
import { tempDir } from './helpers.js';

export const dir = tempDir();
Object.assign(process.env, {
  VICAR_DATA_DIR: path.join(dir, 'data'),
  VICAR_BRAIN_DIR: path.join(dir, 'brain'),
  VICAR_HOST_DIR: path.join(dir, 'host'),
  VICAR_HOST_SOCKET: path.join(dir, 'host.sock'),
  VICAR_LOG_LEVEL: 'error',
  VICAR_TLS: 'off',
  VICAR_HOST: '127.0.0.1',
  VICAR_PORT: '0',
  // A page that connects would download and load the voice, about 1 GB of RAM.
  VICAR_SPEECH_MODELS: 'off',
});
export const PASSWORD = 'a password for tests';

/** A host with fake Claude and Codex (fake-agent.js), on the socket Vicar looks at. */
export async function fakeWorld() {
  const { Host } = await import('../host/src/host.js');
  const { serve } = await import('../host/src/server.js');
  const { agents, drivers } = fakeAgents(['claude', 'codex']);
  const host = new Host({ agents });
  const server = await serve(host);
  const world = {
    host,
    agents,
    drivers,
    /** A thread that is there already; `said` is its first message. Gives its id in Vicar. */
    async thread({ agent = 'claude', cwd = dir, title = 'Fix login', ...more } = {}) {
      const t = await host.call('thread.create', { agent, cwd, title, ...more });
      return `local/${t.id}`;
    },
    get: (id) => host.get(id.replace('local/', '')),
    /** What the agent of that thread was given. */
    got: (id) => drivers.filter((d) => d.thread.id === id.replace('local/', '')).flatMap((d) => d.got),
    close() {
      host.close();
      server.closeAll();
    },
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
export async function startVicar(world, { brain = false, ...options } = {}) {
  world ??= await fakeWorld();
  const { createApp } = await import('../src/app.js');
  const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');
  // Most tests want no orchestrator among the threads.
  if (!brain) Orchestrator.prototype.startBrain = () => {};
  const app = await createApp(options);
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
  world.close();
}
