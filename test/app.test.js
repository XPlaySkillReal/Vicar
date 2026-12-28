// The server's routes over real HTTP, with a host behind them whose agents are fake ones.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanUp, dir, fakeWorld, startVicar, until } from './app-helpers.js';

const shop = path.join(dir, 'shop');
fs.mkdirSync(shop);
let world;
let v;

before(async () => {
  world = await fakeWorld();
  v = await startVicar(world);
  await v.signIn();
  await v.api('PUT', '/api/settings', { notifications: { report: 'off' } }); // no turns of the orchestrator
});
after(async () => {
  await v.stop();
  await cleanUp(world);
});

const boot = async () => (await v.api('GET', '/api/bootstrap')).body;
const at = (id, rest = '') => `/api/threads/${encodeURIComponent(id)}${rest}`;
/** A thread that Vicar knows of. */
const thread = async (o) => {
  const id = await world.thread(o);
  await until(() => listed(id));
  return id;
};
const items = async (id) => (await v.api('GET', at(id, '/items'))).body.items;
const listed = async (id) => (await boot()).fleet.tree[0].threads.find((t) => t.id === id);

test('a thread started from the page: its message goes out as written, and what is wrong is said', async () => {
  const text = 'Fix the login.\n  Keep the indentation.';
  const { status, body } = await v.api('POST', '/api/threads', { machine: 'local', cwd: shop, agent: 'codex', title: 'Fix Login', text, model: 'fake-1', mode: 'edits' });
  assert.equal(status, 200, body.error);
  const t = await listed(body.thread);
  assert.deepEqual([t.title, t.agent, t.model, t.mode, t.cwd], ['Fix Login', 'codex', 'fake-1', 'edits', shop]);
  await until(async () => (await items(body.thread)).some((i) => i.type === 'turn'));
  assert.deepEqual(world.got(body.thread), [text]);
  assert.equal((await boot()).tasks.length, 0, 'what you do yourself is no task of the orchestrator');
  for (const bad of [{ cwd: 'relative', text }, { text }, { cwd: shop }, { cwd: shop, agent: 'nonsense', text }, { cwd: shop, machine: 'elsewhere', text }, { cwd: [shop], text }, { cwd: `${shop}/gone`, text }]) {
    assert.equal((await v.api('POST', '/api/threads', bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await boot()).fleet.tree[0].threads.length, 1);
});

test('the queue: a message waits for the end of the turn, goes in now, or comes back', async () => {
  const id = await thread({ cwd: shop, text: 'hold' });
  await until(() => world.got(id).length);
  const add = async (text) => (await v.api('POST', at(id, '/send'), { text })).body.queued;
  const [one, two] = [await add('one'), await add('two')];
  await until(async () => (await listed(id)).queue.map((q) => q.text).join() === 'one,two');
  assert.deepEqual((await v.api('DELETE', at(id, `/queue/${one}`))).body, { text: 'one' });
  assert.equal((await v.api('DELETE', at(id, `/queue/${one}`))).status, 409);
  assert.equal((await v.api('POST', at(id, `/queue/${two}`))).status, 200);
  await until(() => world.drivers.find((d) => `local/${d.thread.id}` === id).steered.join() === 'two');
  assert.equal((await v.api('POST', at(id, '/interrupt'))).status, 200);
  await until(async () => (await listed(id)).status === 'idle');
});

test('an approval and a question from the page; a plan carried out in a new thread', async () => {
  const id = await thread({ cwd: shop, text: 'approve' });
  const [ask] = await until(async () => { const { asks } = await listed(id); return asks.length && asks; });
  assert.equal((await v.api('POST', at(id, '/answer'), { ask: 'q_other', reply: { decision: 'allow' } })).status, 409);
  assert.equal((await v.api('POST', at(id, '/answer'), { ask: ask.id, reply: { decision: 'deny', message: 'not yet' } })).status, 200);
  await until(async () => (await listed(id)).status === 'idle');
  await v.api('POST', at(id, '/send'), { text: 'plan' });
  const plan = await until(async () => (await items(id)).find((i) => i.type === 'plan'));
  await until(async () => (await listed(id)).status === 'idle');
  const made = (await v.api('POST', at(id, '/implement'), { item: plan.id, fresh: true })).body.thread;
  assert.match(await until(() => world.got(made)[0]), /# Do it/);
  assert.equal((await v.api('POST', at(id, '/implement'), { item: plan.id })).status, 409, 'once is enough');
  assert.equal((await listed(made)).parent, id);
});

test('settle, rename and delete; the changes route answers for the thread it is asked about', async () => {
  const id = await thread({ cwd: shop });
  await v.api('PUT', at(id), { settled: true, title: 'Done with it', nonsense: 1 });
  const t = await until(async () => ((await listed(id))?.settled ? listed(id) : null));
  assert.equal(t.title, 'Done with it');
  assert.equal((await v.api('PUT', at(id), { mode: 'nonsense' })).status, 409);
  const none = await v.api('GET', at(id, '/changes'));
  assert.equal(none.status, 409);
  assert.match(none.body.error, /not in a git repository/);
  assert.equal((await v.api('GET', at(id, '/changes?commit=HEAD;id'))).status, 400);
  assert.equal((await v.api('DELETE', at(id))).status, 200);
  await until(async () => !(await listed(id)));
  assert.equal((await v.api('GET', at(id, '/changes'))).status, 404);
});

test('a finished task keeps its answer and how long it took, and can be taken off the list', async () => {
  const { Tasks } = await import('../src/orchestrator/tasks.js');
  const { openTasks, endedTasks } = await import('../web/js/views/task-list.js');
  const tasks = new Tasks(`${dir}/some-tasks.json`);
  const a = tasks.create({ sessionId: 'a', sessionLabel: 'a', text: 'a' });
  tasks.create({ sessionId: 'b', sessionLabel: 'b', text: 'b' });
  tasks.onStatus([a.id], 'working');
  tasks.ended([a.id], 'done', 'x'.repeat(5000));
  const done = tasks.recent()[1];
  assert.ok(done.result.length <= 1501);
  assert.ok(done.endedAt >= done.createdAt);
  assert.deepEqual([openTasks, endedTasks].map((pick) => pick(tasks.recent()).map((t) => t.text).join()), ['b', 'a']);
  assert.equal(tasks.dismissFinished(), 1);
  assert.deepEqual(tasks.recent().map((t) => t.text), ['b']);
});

test('an agent with several tasks is one agent at work, with the task that matters now', async () => {
  const { agentsAtWork } = await import('../web/js/views/task-list.js');
  const t = (id, sessionId, state) => ({ id, sessionId, state });
  // As the page has them: the newest first.
  const list = [t(6, 'a', 'sent'), t(5, 'b', 'working'), t(4, 'a', 'working'), t(3, 'b', 'blocked'), t(2, 'a', 'working'), t(1, 'c', 'done')];
  assert.deepEqual(agentsAtWork(list, []).map((x) => [x.task.id, x.state]), [[4, 'working'], [3, 'blocked']]);
  assert.deepEqual(agentsAtWork([], []), []);
});

test('every agent at work counts, whether or not the orchestrator gave it a task', async () => {
  const { agentsAtWork } = await import('../web/js/views/task-list.js');
  const ids = async () => {
    const { tasks, fleet } = await boot();
    return agentsAtWork(tasks, fleet.tree.flatMap((m) => m.threads)).map((x) => `${x.id} ${x.state}`);
  };
  const shows = (id, state) => until(async () => (await ids()).includes(`${id} ${state}`));
  const driver = (id) => until(() => world.drivers.findLast((d) => `local/${d.thread.id}` === id && d.finish));

  // The plan was the end of its task; you had it carried out from the page.
  const id = await thread({ cwd: shop, text: 'plan' });
  await until(async () => (await listed(id)).status === 'idle');
  assert.ok(!(await ids()).some((x) => x.startsWith(id)));
  const plan = (await items(id)).find((i) => i.type === 'plan');
  const { send } = world.agents.get('claude').Driver.prototype;
  world.agents.get('claude').Driver.prototype.send = function (m) {
    return send.call(this, m.text.startsWith('PLEASE') ? { ...m, text: 'hold' } : m);
  };
  try {
    await v.api('POST', at(id, '/implement'), { item: plan.id });
    await shows(id, 'working');
    (await driver(id)).finish();
    await until(async () => !(await ids()).some((x) => x.startsWith(id)));
  } finally {
    world.agents.get('claude').Driver.prototype.send = send;
  }

  const asks = await thread({ cwd: shop, text: 'approve' });
  await shows(asks, 'blocked');
  await v.api('POST', at(asks, '/interrupt'));

  // Its turn is over, its subagent in the background is not.
  const back = await thread({ cwd: shop, text: 'background' });
  await until(async () => (await listed(back)).status === 'idle');
  await shows(back, 'working');
  (await driver(back)).finish();
  await until(async () => !(await ids()).some((x) => x.startsWith(back)));

  const base = { status: 'working', agents: [] };
  assert.deepEqual(agentsAtWork([], [{ ...base, id: 'own', role: 'orchestrator' }]), [], 'not the orchestrator itself');
  assert.deepEqual(agentsAtWork([], [{ ...base, id: 'x', status: 'idle', running: false, agents: [{}] }]), [], 'its process is gone');
});

test('a task that ended while Vicar was away is closed and told about', async () => {
  const id = await world.thread({ agent: 'codex', cwd: shop, text: 'hold' });
  const driver = await until(() => world.drivers.find((d) => d.thread.id === id.slice(6) && d.finish));
  const file = path.join(process.env.VICAR_DATA_DIR, 'tasks.json');
  await v.stop();
  const task = (n, sessionId) => ({ id: `t_${n}`, sessionId, sessionLabel: 'x', text: 'Work', state: 'working', createdAt: 1, updatedAt: 1 });
  fs.writeFileSync(file, JSON.stringify([task('ended', id), task('herdr', 'local/w1:p2'), task('gone', 'local/t_gone')]));
  driver.finish();
  fs.writeFileSync(path.join(process.env.VICAR_DATA_DIR, 'plans.json'), JSON.stringify([{ id: 'p_1', argv: ['send', 'api', 'Run the tests'], command: 'send' }]));
  v = await startVicar(world);
  await v.signIn();
  const states = async () => Object.fromEntries((await v.api('GET', '/api/bootstrap')).body.tasks.map((t) => [t.id, t.state]));
  await until(async () => (await states()).t_ended === 'done');
  assert.deepEqual(await states(), { t_ended: 'done', t_herdr: 'stopped', t_gone: 'stopped' });
  assert.match(JSON.stringify((await v.api('GET', '/api/bootstrap')).body.transcript), /Run the tests/);
  assert.ok(fs.existsSync(path.join(process.env.VICAR_DATA_DIR, 'plans.json.before-threads')));
});

test('an earlier conversation from outside goes on as a thread, once', async () => {
  const old = Date.now() - 864e5;
  const items = [{ id: 'u1', type: 'user', turn: 'u1', text: 'Fix it', at: old }, { id: 'm1', type: 'text', turn: 'u1', text: 'Fixed.', at: old }];
  world.agents.pasts = [{ agent: 'codex', session: 's-old', cwd: shop, title: 'Fix it', at: old, items }, { agent: 'codex', session: 's-gone', cwd: `${shop}/gone`, title: 'x', at: old }];
  const list = async () => (await v.api('GET', '/api/machines/local/past')).body.items.map((s) => s.session);
  assert.deepEqual(await list(), ['s-old']);
  const adopt = (session) => v.api('POST', '/api/machines/local/past', { agent: 'codex', session });
  const { thread: id } = (await adopt('s-old')).body;
  const t = await listed(id);
  assert.deepEqual([t.title, t.agent, t.session, t.status, t.unread, t.doneAt], ['Fix it', 'codex', 's-old', 'idle', false, old]);
  assert.deepEqual((await v.api('GET', at(id, '/items'))).body.items.map((i) => i.type), ['user', 'text']);
  assert.deepEqual([(await adopt('s-old')).body.thread, await list()], [id, []]);
  assert.equal((await adopt('s-gone')).status, 409);
  await v.api('POST', at(id, '/send'), { text: 'And now?' });
  await until(() => world.got(id).includes('And now?'));
});

test('usage: what the turns used, and the limits of the accounts', async () => {
  world.agents.known = [{ agent: 'claude', at: 1, limits: [{ id: 'five_hour', used: 12, resetsAt: Date.now() + 1e6 }] }];
  const { limits } = (await v.api('POST', '/api/usage/limits')).body;
  assert.deepEqual(limits.map((l) => [l.machineId, l.agent, l.limits[0].used]), [['local', 'claude', 12]]);
  const { rows } = (await v.api('GET', '/api/usage?days=7')).body;
  assert.ok(rows.length && rows.every((r) => r.machineId === 'local' && r.input > 0));
});

test('a scheduled task from the page: made, run now, not twice at once, removed; no tool of the orchestrator makes one', async () => {
  const body = { cwd: shop, prompt: 'hold', time: '03:00', days: [1], kind: 'claude', zone: 'UTC' };
  assert.equal((await v.api('POST', '/api/schedules', { ...body, days: [] })).status, 400);
  const { schedule } = (await v.api('POST', '/api/schedules', body)).body;
  const url = `/api/schedules/${schedule.id}`;
  const run = await v.api('POST', `${url}/run`);
  assert.equal(run.status, 200, run.body.error);
  await until(() => world.got(run.body.session).includes('hold'));
  await until(async () => (await v.api('POST', `${url}/run`)).status === 409);
  world.drivers.find((d) => `local/${d.thread.id}` === run.body.session).finish();
  const next = await until(async () => (await v.api('POST', `${url}/run`)).body.session);
  assert.notEqual(next, run.body.session);
  await until(async () => !(await listed(run.body.session)), 8000);
  const off = (await v.api('PUT', url, { enabled: false })).body.schedule;
  assert.deepEqual([off.enabled, off.prompt], [false, 'hold']);
  await v.api('DELETE', url);
  assert.deepEqual((await boot()).schedules, []);
  assert.equal((await v.api('PUT', url, {})).status, 404);
  const { TOOLS } = await import('../src/orchestrator/toolset.js');
  assert.ok(!TOOLS.some((t) => /schedule/i.test(t.name)));
});
