// A plan an agent made waits for you: the orchestrator hears of it, however it came about.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { cleanUp, dir, fakeWorld, startVicar, until } from './app-helpers.js';

let world;
let v;
let told; // what the orchestrator was told: [text, options]
let real;

before(async () => {
  world = await fakeWorld();
  v = await startVicar(world);
  await v.signIn();
  const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');
  real = Orchestrator.prototype.notify;
  // `now`: whether it still counted when it came, as an orchestrator with nothing to do looks at it.
  Orchestrator.prototype.notify = function notify(text, o) {
    told.push({ text: typeof text === 'function' ? text() : text, session: o.session, valid: o.valid, now: o.valid() });
  };
});
after(async () => {
  (await import('../src/orchestrator/orchestrator.js')).Orchestrator.prototype.notify = real;
  await v.stop();
  await cleanUp(world);
});

const send = (id, text) => v.api('POST', `/api/threads/${encodeURIComponent(id)}/send`, { text });
const about = (id) => told.filter((t) => t.session === id);
const heard = (id, n = 1) => until(() => about(id).length >= n && about(id)[n - 1]);
const listed = async (id) => (await v.api('GET', '/api/bootstrap')).body.fleet.tree[0].threads.find((t) => t.id === id);

for (const [how, plan] of [['started with plan mode', true], ['that plans unasked', false]]) {
  test(`a thread ${how}: its plan is told about, until you decide`, async () => {
    told = [];
    const id = await world.thread({ plan, cwd: dir, text: 'plan' });
    const t = await heard(id);
    assert.match(t.text, /made a plan for its work, and it waits for approval[\s\S]*Its plan:\n> # Do it[\s\S]*implement_plan/);
    assert.ok(t.text.includes(id));
    assert.doesNotMatch(t.text, /finished/);
    assert.equal(t.now, true);
    const item = (await until(async () => (await listed(id))?.proposed)).id;
    await v.api('POST', `/api/threads/${encodeURIComponent(id)}/implement`, { item });
    await until(() => !t.valid());
    assert.match((await heard(id, 2)).text, /finished its work/);
  });
}

test('a plan made later, and one your answer changes', async () => {
  told = [];
  const id = await world.thread({ cwd: dir, text: 'hello' });
  assert.match((await heard(id)).text, /finished/);
  await send(id, 'plan');
  const first = await heard(id, 2);
  assert.match(first.text, /made a plan/);
  await send(id, 'plan it differently'); // no 15 s without news about a second plan
  assert.match((await heard(id, 3)).text, /made a plan/);
  assert.equal(first.valid(), false);
  await send(id, 'forget it');
  await until(async () => !(await listed(id)).proposed);
});

test('a message that waited since before the plan is no answer to it', async () => {
  told = [];
  const id = await world.thread({ cwd: dir, text: 'hold' });
  const driver = await until(() => world.drivers.find((d) => `local/${d.thread.id}` === id && d.finish));
  await until(() => listed(id));
  await send(id, 'and this');
  await new Promise((r) => setTimeout(r, 5));
  driver.thread.proposePlan('# Do it');
  driver.finish();
  await until(() => world.got(id).includes('and this'));
  await until(async () => (await listed(id)).status !== 'working');
  assert.match(about(id)[0].text, /made a plan/);
  assert.equal(about(id)[0].valid(), true);
});

test('a plan is told about while subagents still work', async () => {
  told = [];
  const id = await world.thread({ cwd: dir, text: 'hold' });
  const driver = await until(() => world.drivers.find((d) => `local/${d.thread.id}` === id && d.finish));
  driver.thread.item({ id: 'bg', type: 'subagent', title: 'Look', status: 'running', background: true });
  driver.thread.proposePlan('# Do it');
  driver.finish();
  assert.match((await heard(id)).text, /made a plan/);
});

test('a question reaches an orchestrator that has nothing to do', async () => {
  told = [];
  const id = await world.thread({ cwd: dir, text: 'approve' });
  assert.equal((await heard(id)).now, true);
});

test('the snapshot, a list and a wait say that a plan waits', async () => {
  const { fleetContext, ToolRunner } = await import('../src/orchestrator/tools.js');
  told = [];
  const id = await world.thread({ cwd: dir, title: 'Planner', text: 'plan' });
  await heard(id);
  const { Fleet } = await import('../src/fleet/fleet.js');
  const fleet = new Fleet({ vault: { on() {}, unlocked: false } });
  fleet.start();
  try {
    await until(() => fleet.get('local')?.status === 'online');
    assert.match(fleetContext(fleet), /"Planner".*its plan waits for approval/);
    const runner = new ToolRunner({ fleet, settings: { get: () => ({}) } });
    const { text } = await runner.run('wait_for_thread', { thread: id }, { turnKind: 'user' });
    assert.match(text, /^State: \w+, its plan waits for approval/);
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
