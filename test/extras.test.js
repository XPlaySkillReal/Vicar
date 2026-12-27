// Over real HTTP: changes sent back, copies of a project, chains, history,
// machines set up in the web UI, and the notice about a damaged file.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanUp, dir, fakeWorld, startVicar, until } from './app-helpers.js';

Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null' });
fs.writeFileSync(path.join(dir, 'gitconfig'), '[user]\nname = Test\nemail = test@example.com\n');
const shop = path.join(fs.realpathSync(dir), 'shop');
fs.mkdirSync(shop);
const git = (...args) => execFileSync('git', ['-C', shop, ...args], { encoding: 'utf8' });
git('init', '-q', '-b', 'main');
fs.writeFileSync(path.join(shop, 'a.txt'), 'one\n');
git('add', '.');
git('commit', '-qm', 'first');

let world;
let p1;
let p2;
let v;
let trees; // the app's copies (worktrees.js)
before(async () => {
  fs.mkdirSync(process.env.VICAR_DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.VICAR_DATA_DIR, 'tasks.json'), '[{"id":');
  world = await fakeWorld();
  [p1, p2] = [await world.thread({ cwd: shop }), await world.thread({ cwd: shop, title: 'Second' })];
  const { Worktrees } = await import('../src/fleet/worktrees.js');
  const { watch } = Worktrees.prototype;
  Worktrees.prototype.watch = function (...args) {
    trees = this;
    return watch.apply(this, args);
  };
  v = await startVicar(world);
  await v.signIn();
  await v.api('PUT', '/api/settings', { notifications: { report: 'off' } });
});
after(async () => {
  await v.stop();
  await cleanUp(world);
});
const at = (id, rest = '') => `/api/threads/${encodeURIComponent(id)}${rest}`;

test('a damaged file is named until you have seen it', async () => {
  const { damaged } = (await v.api('GET', '/api/bootstrap')).body;
  assert.deepEqual(damaged.map((d) => d.file), ['tasks.json']);
  await v.api('POST', '/api/damaged/seen', {});
  assert.deepEqual((await v.api('GET', '/api/bootstrap')).body.damaged, []);
});

test('commit and discard from the changes view', async () => {
  fs.writeFileSync(path.join(shop, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(shop, 'b.txt'), 'b\n');
  const look = async () => (await v.api('GET', at(p1, '/changes'))).body;
  assert.equal((await v.api('POST', at(p1, '/changes/commit'), { message: 'x', seen: 'old' })).status, 409);
  assert.equal((await v.api('POST', at(p1, '/changes/discard'), { path: 'b.txt', seen: (await look()).seen })).status, 200);
  assert.equal(fs.existsSync(path.join(shop, 'b.txt')), false);
  assert.equal((await v.api('POST', at(p1, '/changes/commit'), { message: 'second', seen: (await look()).seen })).status, 200);
  assert.deepEqual((await look()).commits.map((c) => c.subject), ['second', 'first']);
});

test('a thread in a copy of the project; deleting it takes the copy along', async () => {
  const { body } = await v.api('POST', '/api/threads', { cwd: shop, agent: 'claude', title: 'own', text: 'hi', worktree: true });
  assert.ok(body.thread, body.error);
  const params = world.get(body.thread).meta;
  assert.equal(params.cwd, `${shop}-worktrees/own`);
  await until(() => !world.get(body.thread).turn);
  const shown = async () => (await v.api('GET', '/api/bootstrap')).body.fleet.tree[0].threads.find((t) => t.id === body.thread);
  assert.equal((await shown()).project, shop); // under its project, not under the copy
  const { worktree } = (await v.api('GET', at(body.thread, '/worktree'))).body;
  assert.deepEqual(worktree, { path: params.cwd, branch: 'vicar/own', dirty: false, commits: 0 });
  assert.equal((await v.api('GET', at(p1, '/worktree'))).body.worktree, null);
  const memory = (await v.api('GET', '/api/memory')).body.projects.map((p) => p.cwd);
  assert.equal(memory.includes(params.cwd), false); // no project of its own
  const closed = await v.api('DELETE', at(body.thread));
  assert.match(closed.body.note, /is removed/);
  assert.equal(fs.existsSync(params.cwd), false);
});

test('a copy that was cleaned up is there again before its agent gets your message', async () => {
  const { body } = await v.api('POST', '/api/threads', { cwd: shop, agent: 'claude', title: 'rested', text: 'hi', worktree: true });
  await until(() => !world.get(body.thread).turn);
  const { cwd } = world.get(body.thread).meta;
  const machine = { id: 'local', label: 'here', exec: (script, o) => trees.fleet.get('local').exec(script, o) };
  assert.equal((await trees.remove(machine, trees.of('local', cwd), { later: true })).removed, true);
  assert.equal(fs.existsSync(cwd), false);
  const { items } = (await v.api('GET', '/api/history')).body;
  for (const t of items.filter((x) => x.cwd === cwd)) assert.equal(t.project, shop);
  assert.equal((await v.api('POST', at(body.thread, '/send'), { text: 'go on' })).status, 200);
  assert.ok(fs.existsSync(path.join(cwd, 'a.txt')));
  await until(() => !world.get(body.thread).turn);
  assert.match((await v.api('DELETE', at(body.thread))).body.note, /is removed/);
});

test('a chain planned in the web UI, step after step', async () => {
  const first = await v.api('POST', '/api/plans', { done: p1, cwd: shop, machine: 'local', agent: 'claude', prompt: '--attach is a flag\nof ours', worktree: true });
  assert.equal(first.status, 200, first.body.error);
  assert.equal(first.body.plan.what, '--attach is a flag\nof ours');
  const second = await v.api('POST', '/api/plans', { after: first.body.plan.id, thread: p2, prompt: 'review it' });
  assert.deepEqual([second.body.plan.command, second.body.plan.after.id], ['send_message', first.body.plan.id]);
  assert.equal((await v.api('POST', '/api/plans', { done: 'local/t_gone', thread: p2, prompt: 'x' })).status, 400);
  assert.equal((await v.api('POST', '/api/plans', { done: p1, thread: p2, prompt: ' ' })).status, 400);
  assert.equal((await v.api('GET', '/api/bootstrap')).body.plans.length, 2);
  await v.api('DELETE', `/api/plans/${first.body.plan.id}`);
  assert.equal((await v.api('GET', '/api/bootstrap')).body.plans.length, 0);
});

test('history: found by word, and gone when you say so', async () => {
  const { History } = await import('../src/orchestrator/history.js');
  const { paths } = await import('../src/config.js');
  new History(paths.historyDir).task({ id: 't_1', state: 'done', createdAt: Date.now(), sessionLabel: 'claude' }, { text: 'polish the checkout', cwd: shop });
  const find = async (q) => (await v.api('GET', `/api/history?type=task&q=${q}`)).body.items;
  assert.equal((await find('CHECKOUT'))[0].cwd, shop);
  assert.equal((await v.api('GET', '/api/history?type=task&outcome=failed')).body.items.length, 0);
  assert.deepEqual((await v.api('GET', '/api/history/days?type=task&zone=UTC')).body.days.map((d) => d.done), [1]);
  assert.deepEqual((await v.api('GET', '/api/history/days?type=audit')).body.days, []);
  assert.deepEqual((await v.api('GET', '/api/audit')).body, { items: [], more: false });
  await v.api('DELETE', '/api/history');
  assert.deepEqual(await find(''), []);
});

test('a machine whose agents run here, set up and removed in the web UI', async () => {
  const hostKeys = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake root@box';
  assert.match((await v.api('POST', '/api/remotes/key', { id: 'box' })).body.publicKey, /^ssh-ed25519 /);
  assert.equal((await v.api('POST', '/api/remotes/key', { id: '../x' })).status, 400);
  assert.equal((await v.api('POST', '/api/remotes/key', { id: 'local' })).status, 409);
  const def = { id: 'box', label: 'Box', host: '192.0.2.5', username: 'dev', hostKeys };
  assert.equal((await v.api('POST', '/api/remotes', { ...def, hostKeys: '' })).status, 400);
  assert.equal((await v.api('POST', '/api/remotes', def)).status, 200);
  assert.equal((await v.api('POST', '/api/remotes', def)).status, 409);
  const tree = async () => (await v.api('GET', '/api/bootstrap')).body.fleet.tree.map((m) => m.label);
  assert.equal((await tree()).includes('Box'), true);
  assert.equal((await v.api('POST', '/api/remotes/box/test', { folder: 'relative' })).status, 400);
  assert.equal((await v.api('DELETE', '/api/remotes/box')).status, 200);
  assert.equal((await tree()).includes('Box'), false);
  assert.equal((await v.api('DELETE', '/api/remotes/box')).status, 404);
});
