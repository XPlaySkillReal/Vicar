// Scheduled tasks: when they run, and above all when they do not.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = (process.env.VICAR_DATA_DIR = tempDir('vicar-sched-'));
const { MAX_SCHEDULES, Schedules, scheduleFrom } = await import('../src/schedules.js');

const task = { cwd: '/srv/shop', prompt: 'Run the tests', time: '08:00', days: [0, 1, 2, 3, 4, 5, 6], zone: 'UTC' };
let n = 0;

function make({ at = '2026-03-02T07:00:00Z', file = path.join(dir, `s${++n}.json`), ...over } = {}) {
  const world = { now: new Date(at), started: [], closed: [], status: new Map(), trouble: [] };
  const s = new Schedules({
    file,
    now: () => world.now,
    start: async (item) => {
      if (world.fail) throw new Error('no such folder');
      const id = `local/w${world.started.push(item.id)}:p1`;
      world.status.set(id, 'working');
      return id;
    },
    status: (id) => world.status.get(id) ?? null,
    close: async (id) => world.closed.push(id),
    ...over,
  });
  s.on('trouble', (t) => world.trouble.push([t.state, t.paused]));
  const go = async (time) => {
    world.now = new Date(time);
    s.tick();
    await new Promise((r) => setImmediate(r));
  };
  return { s, world, go, file };
}

test('once a day at its time, a little late at most, on its days', async () => {
  const { s, world, go } = make();
  s.add({ ...task, days: [1, 2] }); // 2026-03-02 is a Monday
  await go('2026-03-02T07:59:00Z');
  assert.equal(world.started.length, 0);
  await go('2026-03-02T08:00:10Z');
  await go('2026-03-02T08:00:30Z');
  world.status.set('local/w1:p1', 'done');
  await go('2026-03-02T08:05:00Z');
  assert.equal(world.started.length, 1);
  await go('2026-03-03T08:11:00Z');
  assert.equal(world.started.length, 1, 'missed: not made up for');
  await go('2026-03-04T08:00:00Z');
  assert.equal(world.started.length, 1, 'not a Wednesday');
});

test('in the time zone of the user; a time just over waits for the next day; a restart does not run it twice', async () => {
  const { s, world, go, file } = make({ at: '2026-03-02T08:03:00Z' });
  s.add(task);
  await go('2026-03-02T08:04:00Z');
  assert.equal(world.started.length, 0);
  s.add({ ...task, zone: 'Asia/Tokyo', time: '17:05' });
  await go('2026-03-02T08:05:00Z');
  assert.equal(world.started.length, 1);
  const again = make({ file, at: '2026-03-02T08:06:00Z' });
  await again.go('2026-03-02T08:06:00Z');
  assert.equal(again.s.list().length, 2);
  assert.equal(again.world.started.length, 0);
});

test('never on top of a run that works or waits; the finished one is closed, if you like', async () => {
  const { s, world, go } = make();
  const a = s.add(task);
  await go('2026-03-02T08:00:00Z');
  await go('2026-03-03T08:00:00Z');
  world.status.set('local/w1:p1', 'blocked');
  await go('2026-03-04T08:00:00Z');
  assert.equal(world.started.length, 1);
  assert.deepEqual(world.trouble, [['skipped', false], ['skipped', false]]);
  world.status.set('local/w1:p1', 'idle');
  await go('2026-03-05T08:00:00Z');
  assert.equal(world.started.length, 2);
  assert.deepEqual(world.closed, ['local/w1:p1']);
  world.status.set('local/w2:p1', 'done');
  s.update(a.id, { closeLast: false });
  await go('2026-03-06T08:00:00Z');
  assert.equal(world.started.length, 3);
  assert.equal(world.closed.length, 1);
});

test('three failures in a row pause it; an obstacle skips; off is off', async () => {
  const { s, world, go } = make();
  const a = s.add(task);
  world.fail = true;
  for (const day of ['02', '03', '04', '05']) await go(`2026-03-${day}T08:00:00Z`);
  assert.deepEqual(world.trouble, [['failed', false], ['failed', false], ['failed', true]]);
  assert.equal(s.get(a.id).enabled, false);
  s.update(a.id, { enabled: true });
  assert.equal(s.get(a.id).fails, 0);

  const full = make({ obstacle: () => 'limit' });
  full.s.add(task);
  await full.go('2026-03-02T08:00:00Z');
  assert.deepEqual([full.world.started.length, full.world.trouble], [0, [['skipped', false]]]);
});

test('what is asked for is checked, and there is a most', () => {
  for (const bad of [{ prompt: ' ' }, { cwd: 'shop' }, { time: '8' }, { days: [] }, { days: [7] }, { cwd: 1 }]) assert.throws(() => scheduleFrom({ ...task, ...bad }), JSON.stringify(bad));
  const { s } = make();
  for (let i = 0; i < MAX_SCHEDULES; i++) s.add(task);
  assert.throws(() => s.add(task), /already 20/);
});

test('the last runs are kept; one that fails later is that run, not another', async () => {
  let failLater;
  const { s, world, go, file } = make({ start: async (item, onFail) => ((failLater = onFail), `local/r${world.started.push(item.id)}`) });
  const { id } = s.add(task);
  await go('2026-03-02T08:00:10Z');
  assert.deepEqual(s.get(id).runs.map((r) => [r.state, r.session]), [['started', 'local/r1']]);
  failLater(new Error('the agent stopped'));
  assert.deepEqual(s.get(id).runs.map((r) => [r.state, r.text]), [['failed', 'the agent stopped']]);
  world.status.set('local/r1', 'working');
  await go('2026-03-03T08:00:10Z');
  assert.deepEqual(s.get(id).runs.map((r) => r.state), ['failed', 'skipped']);
  world.status.clear();
  for (let i = 0; i < 20; i++) await s.run(id);
  assert.equal(s.get(id).runs.length, 14);
  assert.equal(new Schedules({ file }).list()[0].runs.length, 14);
});
