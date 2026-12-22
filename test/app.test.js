// The server's routes over real HTTP, with a fake herdr behind them.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cleanUp, herdrWorld, startVicar, until } from './app-helpers.js';

const world = herdrWorld();
const CLAUDE = encodeURIComponent('local/w1:p1');
let v;

before(async () => {
  v = await startVicar(world);
  await v.signIn();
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
