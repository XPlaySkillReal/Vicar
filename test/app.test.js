// The server's routes over real HTTP, with a fake herdr behind them.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cleanUp, dir, herdrWorld, startVicar, until } from './app-helpers.js';

const world = herdrWorld();
const CLAUDE = encodeURIComponent('local/w1:p1');
let v;

before(async () => {
  v = await startVicar(world);
  await v.signIn();
  await v.api('PUT', '/api/settings', { notifications: { report: 'off' } }); // no turns of the orchestrator
});
after(async () => {
  await v.stop();
  await cleanUp(world);
});

const boot = async () => (await v.api('GET', '/api/bootstrap')).body;
const sent = () => world.calls.filter(([m]) => m === 'agent.prompt').map(([, p]) => p.text);

test('an agent stopped at its limit: messages wait for the reset, and it can be told to go on then', async () => {
  const usual = world.screens.get('w1:p1');
  assert.equal((await v.api('POST', `/api/sessions/${CLAUDE}/continue`)).status, 409);
  world.screens.set('w1:p1', '● Working on it.\n  ⎿  Usage limit reached · try again in 2 hours\n\n❯ ');
  const res = await v.api('POST', `/api/sessions/${CLAUDE}/continue`);
  assert.equal(res.status, 200, res.body.error);
  const item = await until(async () => (await boot()).later.find((i) => i.waitUntil));
  assert.ok(Math.abs(item.waitUntil - Date.now() - 2 * 3600e3) < 2 * 60e3);
  assert.deepEqual(sent(), []);
  assert.equal((await v.api('DELETE', `/api/later/${item.id}`)).status, 200);

  // The setting does the same by itself when a turn ends at the limit.
  assert.equal((await v.api('PUT', '/api/settings', { sessions: { continueAfterLimit: 'yes' } })).status, 400);
  await v.api('PUT', '/api/settings', { sessions: { continueAfterLimit: true } });
  world.status('w1:p1', 'working');
  await until(async () => (await boot()).fleet.summary.working === 1);
  world.status('w1:p1', 'idle');
  const auto = await until(async () => (await boot()).later[0]);
  assert.match(auto.text, /^Continue where/);
  await v.api('DELETE', `/api/later/${auto.id}`);
  await v.api('PUT', '/api/settings', { sessions: { continueAfterLimit: false } });

  world.screens.set('w1:p1', usual);
  await v.api('POST', `/api/sessions/${CLAUDE}/later`, { text: 'next step' });
  await until(() => sent().includes('next step'));
});

test('a session started from the page: its prompt goes out as written, and what is wrong is said', async () => {
  const task = 'Fix the login.\n  Keep the indentation.';
  const { status, body } = await v.api('POST', '/api/sessions', { machine: 'local', cwd: '/srv/shop', kind: 'codex', name: 'Fix Login', prompt: task });
  assert.equal(status, 200, body.error);
  assert.equal(body.session, 'local/w2:p1');
  assert.ok((await boot()).fleet.tree[0].workspaces.some((w) => w.panes.some((p) => p.id === body.session && p.name === 'fix-login')), 'listed at once');
  const start = world.calls.find(([m]) => m === 'agent.start')[1];
  assert.deepEqual([start.kind, start.name], ['codex', 'fix-login']);
  await until(() => sent().includes(task), 10000);
  await until(async () => (await boot()).tasks.some((t) => t.sessionId === body.session));

  for (const bad of [{ cwd: 'relative' }, {}, { cwd: '/srv', kind: 'nonsense' }, { cwd: '/srv', machine: 'elsewhere' }, { cwd: ['/srv'] }]) {
    assert.equal((await v.api('POST', '/api/sessions', bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(world.calls.filter(([m]) => m === 'agent.start').length, 1);
});

test('the changes route answers for the session it is asked about', async () => {
  const none = await v.api('GET', `/api/sessions/${CLAUDE}/changes`);
  assert.equal(none.status, 409);
  assert.match(none.body.error, /not in a git repository/);
  assert.equal((await v.api('GET', `/api/sessions/${CLAUDE}/changes?commit=HEAD;id`)).status, 400);
  assert.equal((await v.api('GET', '/api/sessions/local%2Fgone/changes')).status, 404);
});

test('folders to offer: open sessions first, then known projects, of that machine only', async () => {
  const { knownFolders } = await import('../web/js/views/new-session.js');
  const s = (id, cwd, over = {}) => ({ machine: { id }, cwd, agent: 'claude', ...over });
  const projects = [{ machineId: 'a', cwd: '/p/old' }, { machineId: 'a', cwd: '/p/open' }, { machineId: 'b', cwd: '/p/b' }];
  assert.deepEqual(knownFolders('a', [s('a', '/p/open'), s('b', '/x'), s('a', '/brain', { orchestrator: true }), s('a', '/sh', { agent: null })], projects), ['/p/open', '/p/old']);
});

test('a finished task keeps its answer and how long it took, and can be taken off the list', async () => {
  const { Tasks } = await import('../src/orchestrator/tasks.js');
  const task = async (text) => (await boot()).tasks.find((t) => t.text === text);
  const { session } = (await v.api('POST', '/api/sessions', { cwd: '/srv/hello', kind: 'claude', prompt: 'Say hello' })).body;
  const pane = session.split('/')[1];
  world.screens?.set?.(pane, '● Hello from Claude.');
  await until(() => task('Say hello'), 10000);
  world.status(pane, 'working');
  await until(async () => (await task('Say hello')).state === 'working');
  world.status(pane, 'idle');
  await until(async () => (await task('Say hello')).result, 8000);
  const done = await task('Say hello');
  assert.equal(done.state, 'done');
  assert.match(done.result, /Hello from Claude/);
  assert.ok(done.endedAt >= done.createdAt);
  await v.api('POST', `/api/tasks/${done.id}/dismiss`);
  assert.equal(await task('Say hello'), undefined);

  const { openTasks, endedTasks } = await import('../web/js/views/task-list.js');
  const tasks = new Tasks(`${dir}/some-tasks.json`);
  const a = tasks.create({ sessionId: 'a', sessionLabel: 'a', text: 'a' });
  tasks.create({ sessionId: 'b', sessionLabel: 'b', text: 'b' });
  tasks.onAgentStatus('a', 'working');
  tasks.onAgentStatus('a', 'done');
  tasks.setResult(a.id, 'x'.repeat(5000));
  assert.ok(tasks.recent()[1].result.length <= 1501);
  assert.deepEqual([openTasks, endedTasks].map((pick) => pick(tasks.recent()).map((t) => t.text).join()), ['b', 'a']);
  assert.equal(tasks.dismissFinished(), 1);
  assert.deepEqual(tasks.recent().map((t) => t.text), ['b']);
});

test('a scheduled task from the page: made, run now, not twice at once, removed; no tool of the orchestrator makes one', async () => {
  const body = { cwd: '/srv/nightly', prompt: 'Run the tests', time: '03:00', days: [1], kind: 'claude', zone: 'UTC' };
  assert.equal((await v.api('POST', '/api/schedules', { ...body, days: [] })).status, 400);
  const { schedule } = (await v.api('POST', '/api/schedules', body)).body;
  const run = await v.api('POST', `/api/schedules/${schedule.id}/run`);
  assert.equal(run.status, 200, run.body.error);
  await until(() => sent().includes('Run the tests'), 10000);
  world.status(run.body.session.split('/')[1], 'working');
  await until(async () => (await v.api('POST', `/api/schedules/${schedule.id}/run`)).status === 409);
  world.status(run.body.session.split('/')[1], 'idle');
  const next = await until(async () => (await v.api('POST', `/api/schedules/${schedule.id}/run`)).body.session, 10000);
  assert.notEqual(next, run.body.session);
  await until(() => world.calls.some(([m, p]) => m === 'pane.close' && p.pane_id === run.body.session.split('/')[1]));
  const off = (await v.api('PUT', `/api/schedules/${schedule.id}`, { enabled: false })).body.schedule;
  assert.deepEqual([off.enabled, off.prompt], [false, 'Run the tests']);
  await v.api('DELETE', `/api/schedules/${schedule.id}`);
  assert.deepEqual((await boot()).schedules, []);
  assert.equal((await v.api('PUT', `/api/schedules/${schedule.id}`, {})).status, 404);
  const { cliHelp } = await import('../src/orchestrator/cli.js');
  assert.match(cliHelp(), /start/);
  assert.doesNotMatch(cliHelp(), /schedule/i);
});
