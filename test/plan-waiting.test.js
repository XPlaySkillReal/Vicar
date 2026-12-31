// A plan an agent made waits for you: you are told, however it came about.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { cleanUp, dir, fakeWorld, startVicar, until } from './app-helpers.js';

let world;
let v;
let orchestrator;
let told = []; // what you were told of the threads: [{ session, title }]

before(async () => {
  world = await fakeWorld();
  const { Notifier } = await import('../src/notify.js');
  const { send } = Notifier.prototype;
  Notifier.prototype.send = function (what) {
    if (what.session) told.push(what);
    return send.call(this, what);
  };
  const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');
  const { start } = Orchestrator.prototype;
  Orchestrator.prototype.start = function () {
    orchestrator = this;
    return start.call(this);
  };
  v = await startVicar(world);
  await v.signIn();
});
after(async () => {
  await v.stop();
  await cleanUp(world);
});

const send = (id, text) => v.api('POST', `/api/threads/${encodeURIComponent(id)}/send`, { text });
const about = (id) => told.filter((t) => t.session === id);
const heard = (id, n = 1) => until(() => about(id).length >= n && about(id)[n - 1]);
const listed = async (id) => (await v.api('GET', '/api/bootstrap')).body.fleet.tree[0].threads.find((t) => t.id === id);

for (const [how, plan] of [['started with plan mode', true], ['that plans unasked', false]]) {
  test(`a thread ${how}: its plan is told about, until you decide`, async () => {
    const id = await world.thread({ plan, cwd: dir, text: 'plan' });
    assert.match((await heard(id)).title, /has a plan for you$/);
    const item = (await until(async () => (await listed(id))?.proposed)).id;
    await v.api('POST', `/api/threads/${encodeURIComponent(id)}/implement`, { item });
    await until(async () => !(await listed(id)).proposed);
    assert.match((await heard(id, 2)).title, / is done$/);
  });
}

test('a plan made later, and one your answer changes', async () => {
  const id = await world.thread({ cwd: dir, text: 'hello' });
  assert.match((await heard(id)).title, / is done$/);
  await send(id, 'plan');
  assert.match((await heard(id, 2)).title, /has a plan/);
  await send(id, 'plan it differently');
  assert.match((await heard(id, 3)).title, /has a plan/);
  await send(id, 'forget it');
  await until(async () => !(await listed(id)).proposed);
});

test('a question about a plan leaves it open: the answer is told, and then it can be approved', async () => {
  const id = await world.thread({ plan: true, cwd: dir, title: 'Asked' });
  await until(() => listed(id));
  await orchestrator.runner.run('work', { thread: id, prompt: 'plan it', plan: true }, { turnKind: 'user' });
  const { id: item } = await until(async () => (await listed(id))?.proposed);
  await until(async () => (await listed(id)).status === 'idle');
  const run = (tool, args) => orchestrator.runner.run(tool, { thread: id, ...args }, { turnKind: 'user' });
  assert.equal((await run('work', { prompt: 'hold on', plan: true })).ok, true);
  const driver = await until(() => world.drivers.find((d) => `local/${d.thread.id}` === id && d.finish));
  await until(async () => !(await listed(id)).proposed); // while its agent may be writing a new one
  // A go-ahead that comes as a message meanwhile only waits its turn: the thread goes on planning.
  assert.equal((await run('work', { prompt: 'go ahead' })).ok, true);
  assert.deepEqual([driver.thread.meta.plan, driver.thread.meta.queue.length, driver.thread.items.get(item).state], [true, 1, 'open']);
  const note = () => orchestrator.transcript.filter((e) => e.ask?.id === item).map((e) => e.ask.state);
  assert.deepEqual(note(), ['open'], 'not "no longer needed" while it answers');
  driver.thread.item({ id: 'why', type: 'text', text: 'Because of the tests.' });
  driver.finish();
  await until(() => world.got(id).some((x) => x.startsWith('go ahead')));
  assert.equal((await until(async () => (await listed(id)).proposed)).id, item);
  assert.deepEqual([driver.thread.meta.plan, world.got(id).some((x) => x.includes('# Do it'))], [true, false], 'nothing was carried out');
  const entry = await until(() => orchestrator.transcript.find((e) => /answered about its plan/.test(e.text)));
  assert.match(entry.text, /still waits for your approval: Because of the tests/);
  assert.equal(entry.ask, undefined, 'the page shows the answer, not only a card');
  assert.equal((await until(() => about(id).find((x) => /answered about its plan/.test(x.title)))).body, 'Because of the tests.');
  assert.equal((await run('answer', { carry_out: 'here' })).ok, true);
  await until(() => world.got(id).some((x) => x.includes('# Do it')));
  assert.equal((await listed(id)).proposed, null);
  await until(() => note()[0] === 'answered');
});

test('a message that waited since before the plan is no answer to it', async () => {
  const id = await world.thread({ cwd: dir, text: 'hold' });
  const driver = await until(() => world.drivers.find((d) => `local/${d.thread.id}` === id && d.finish));
  await until(() => listed(id));
  await send(id, 'and this');
  await new Promise((r) => setTimeout(r, 5));
  driver.thread.proposePlan('# Do it');
  driver.finish();
  await until(() => world.got(id).includes('and this'));
  await until(async () => (await listed(id)).status !== 'working');
  assert.match(about(id)[0].title, /has a plan/);
  assert.ok((await listed(id)).proposed, 'it still waits');
});

test('a plan is told about while subagents still work', async () => {
  const id = await world.thread({ cwd: dir, text: 'hold' });
  const driver = await until(() => world.drivers.find((d) => `local/${d.thread.id}` === id && d.finish));
  driver.thread.item({ id: 'bg', type: 'subagent', title: 'Look', status: 'running', background: true });
  driver.thread.proposePlan('# Do it');
  driver.finish();
  assert.match((await heard(id)).title, /has a plan/);
});

test('a question is told about, and the plan of a wish comes with its text', async () => {
  const id = await world.thread({ cwd: dir, text: 'approve' });
  assert.match((await heard(id)).title, /needs your answer/);
  // One that the orchestrator gave out: in the conversation, to read there.
  const wish = await world.thread({ cwd: dir, title: 'Wish' });
  await until(() => listed(wish));
  await orchestrator.runner.run('work', { thread: wish, prompt: 'plan it' }, { turnKind: 'user' });
  const entry = await until(() => orchestrator.transcript.find((e) => /Wish.*has a plan that waits/.test(e.text)));
  assert.match(entry.text, /Wish[\s\S]*\n\n# Do it/);
  assert.equal(orchestrator.queue.length, 0, 'and it costs no turn');
});

test('the snapshot and a look say that a plan waits', async () => {
  const { fleetContext, ToolRunner } = await import('../src/orchestrator/tools.js');
  const id = await world.thread({ cwd: dir, title: 'Planner', text: 'plan' });
  await heard(id);
  const { Fleet } = await import('../src/fleet/fleet.js');
  const fleet = new Fleet({ vault: { on() {}, unlocked: false } });
  fleet.start();
  try {
    await until(() => fleet.get('local')?.status === 'online');
    assert.match(fleetContext(fleet), /"Planner".*its plan waits for approval/);
    const runner = new ToolRunner({ fleet, settings: { get: () => ({}) } });
    const { text } = await runner.run('look', { thread: id }, { turnKind: 'user' });
    assert.match(text, /its plan waits for approval/);
  } finally {
    fleet.stopAll();
  }
});

test('claude: a plan mode it went into by itself ends when its plan is carried out', async () => {
  const { ClaudeDriver } = await import('../host/src/agents/claude.js');
  const modes = [];
  const thread = { meta: { mode: 'edits', plan: false, cwd: dir }, items: new Map(), turnStarted() {}, context() {} };
  const d = new ClaudeDriver(thread, {});
  Object.assign(d, { applied: { mode: d.permissionMode() }, query: { setPermissionMode: async (m) => modes.push(m) } });
  await d.configure({ plan: false });
  d.on({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'e', name: 'EnterPlanMode', input: {} }] } });
  await d.configure({ effort: '' });
  assert.deepEqual(modes, []);
  await d.configure({ plan: false });
  await d.configure({ plan: false });
  assert.deepEqual(modes, ['acceptEdits']);
});
