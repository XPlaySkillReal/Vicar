// Commands a project offers (.vicar.json): read, allowed by you, run in a
// thread and in a new copy, through the real host with a fake agent.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanUp, dir as tmp, fakeWorld, startVicar, until } from './app-helpers.js';

Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
const { Actions, parseActions } = await import('../src/fleet/actions.js');
const dir = fs.realpathSync(tmp);
let world;
let v;
let n = 0;

before(async () => {
  world = await fakeWorld();
  v = await startVicar(world);
  await v.signIn();
});
after(async () => {
  await v?.stop();
  await cleanUp(world);
});

function project(actions) {
  const root = path.join(dir, `shop ${++n}`);
  fs.mkdirSync(path.join(root, 'web'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  const offer = (list) => {
    fs.writeFileSync(path.join(root, '.vicar.json'), JSON.stringify({ actions: list }));
    git('add', '-A');
    git('commit', '-qm', 'actions');
  };
  fs.writeFileSync(path.join(root, 'web/x'), '');
  offer(actions);
  return { root, git, offer };
}
const SETUP = { name: 'Setup', command: 'pwd > made', onCopy: true };
const see = (cwd) => v.api('GET', `/api/actions?${new URLSearchParams({ machine: 'local', cwd })}`);
const allow = (cwd, ...commands) => v.api('POST', '/api/actions/allow', { machine: 'local', cwd, commands });
const start = async (cwd) => {
  const { body } = await v.api('POST', '/api/threads', { machine: 'local', cwd, agent: 'claude', text: 'go', worktree: true });
  await until(() => world.got(body.thread).length);
  return world.get(body.thread);
};

test('what is wrong with the file is said; what cannot be seen is refused', () => {
  assert.deepEqual(parseActions(''), []);
  assert.deepEqual(parseActions('{"actions":[{"name":"Dev","command":"x","url":"javascript:alert(1)"}]}'), [{ name: 'Dev', command: 'x', onCopy: false }]);
  for (const [text, why] of [['{', /\.vicar\.json/], ['{"actions":{}}', /list/], ['{"actions":[{"name":"x"}]}', /command/], ['{"actions":[{"name":"x","command":"a"},{"name":"x","command":"b"}]}', /twice/], [JSON.stringify({ actions: [{ name: 'x', command: 'ls \u202e# mr' }] }), /cannot be seen/], [JSON.stringify({ actions: [{ name: 'x', command: 'ls\rrm' }] }), /cannot be seen/]]) assert.throws(() => parseActions(text), why);
});

test('a copy is set up only with commands you allowed; a changed one asks again', async () => {
  const { root, offer } = project([SETUP, { name: 'Test', command: 'echo tested' }]);
  let t = await start(root);
  assert.equal(t.meta.setup ?? null, null);
  assert.equal(fs.existsSync(path.join(t.meta.cwd, 'made')), false, 'not without your OK');

  const { body } = await see(path.join(root, 'web'));
  assert.deepEqual([body.root, body.project, body.actions.map((a) => a.allowed)], [root, root, [false, false]]);
  assert.equal((await allow(root, 'rm -rf /')).status, 409, 'only what the project has');
  assert.deepEqual((await allow(root, SETUP.command)).body.actions.map((a) => a.allowed), [true, false]);
  assert.equal(new Actions().allowed.length, 1, 'kept over a restart');

  t = await start(path.join(root, 'web'));
  assert.equal(t.meta.cwd.endsWith('/web'), true);
  assert.equal(fs.readFileSync(path.join(t.meta.copy.path, 'made'), 'utf8').trim(), t.meta.copy.path, 'at the top of the copy');
  assert.deepEqual(t.read().items.slice(0, 2).map((i) => i.type), ['user', 'tool']);

  offer([{ ...SETUP, command: 'pwd > other' }]);
  t = await start(root);
  assert.deepEqual([fs.existsSync(path.join(t.meta.cwd, 'made')), fs.existsSync(path.join(t.meta.cwd, 'other'))], [false, false]);
});

test('a setup that fails shows its output, and the agent goes on knowing it', async () => {
  const { root } = project([{ ...SETUP, command: 'echo no network >&2; exit 7' }]);
  await allow(root, 'echo no network >&2; exit 7');
  const t = await start(root);
  const step = t.read().items.find((i) => i.action);
  assert.deepEqual([step.status, step.output], ['error', 'no network\n']);
  assert.match(world.got(`local/${t.id}`)[0], /exit code 7/);
});

test('a command runs in a thread once it is allowed, and is stopped', async () => {
  const { root } = project([{ name: 'Dev', command: 'echo up; sleep 60', url: 'http://localhost:5173' }]);
  const id = await world.thread({ cwd: root });
  await until(async () => (await v.api('GET', '/api/bootstrap')).body.fleet.tree[0].threads.some((t) => t.id === id));
  const url = `/api/threads/${encodeURIComponent(id)}`;
  const dev = { name: 'Dev', command: 'echo up; sleep 60' };
  assert.match((await v.api('POST', `${url}/run`, dev)).body.error, /Allow/);
  await allow(root, dev.command);
  assert.match((await v.api('POST', `${url}/run`, { ...dev, command: 'id' })).body.error, /changed/);
  const { body } = await v.api('POST', `${url}/run`, dev);
  await until(() => world.get(id).items.get(body.id)?.output === 'up\n');
  assert.equal(world.get(id).summary().runs[0].url, 'http://localhost:5173');
  assert.equal((await v.api('POST', `${url}/stop-run`, { item: body.id })).status, 200);
  await until(() => world.get(id).items.get(body.id).status === 'stopped');
});

test('a machine whose app is too old says so instead of leaving the setup out silently', async () => {
  const actions = new Actions(path.join(dir, 'none.json'));
  const machine = { id: 'old', label: 'Old', exec: async () => `/p\x1e/p\x1e${JSON.stringify({ actions: [SETUP] })}` };
  assert.match((await actions.forCopy(machine, '/p')).note, /too old/);
  assert.match((await actions.forCopy({ ...machine, can: () => true }, '/p')).note, /has not allowed/);
});
