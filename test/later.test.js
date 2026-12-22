import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Later } from '../src/herdr/later.js';

function fakeFleet(status = 'working') {
  const fleet = new EventEmitter();
  fleet.session = { id: 'local/w1:p1', status };
  fleet.resolve = (ref) => {
    if (ref !== fleet.session.id) throw new Error('no such session');
    return { session: fleet.session };
  };
  fleet.finish = (to = 'done') => {
    const from = fleet.session.status;
    fleet.session.status = to;
    fleet.emit('agent-status', { session: fleet.session, from, to });
  };
  return fleet;
}

const tick = () => new Promise((r) => setImmediate(r));

test('send when done: waits for the turn to end, then one prompt per turn', async () => {
  const fleet = fakeFleet('working');
  const sent = [];
  const later = new Later({ fleet, send: async (_s, text) => sent.push(text) });
  later.add('local/w1:p1', 'first');
  later.add('local/w1:p1', 'second');
  await tick();
  assert.deepEqual(sent, [], 'nothing while it works');
  assert.equal(later.list().length, 2);

  fleet.finish('blocked');
  await tick();
  assert.deepEqual(sent, [], 'a question holds the queue');

  fleet.finish('done');
  await tick();
  assert.deepEqual(sent, ['first']);
  assert.equal(later.list().length, 1);

  // Still "done" from before: the next one waits for the turn it started.
  fleet.emit('change');
  await tick();
  assert.deepEqual(sent, ['first']);
  fleet.finish('working');
  fleet.finish('idle');
  await tick();
  assert.deepEqual(sent, ['first', 'second']);
  later.close();
});

test('send when done: sent at once when the agent is free, cancel works, errors keep it', async () => {
  const fleet = fakeFleet('idle');
  const sent = [];
  let fail = true;
  const later = new Later({
    fleet,
    send: async (_s, text) => {
      if (fail) throw new Error('pane gone');
      sent.push(text);
    },
  });
  later.add('local/w1:p1', 'now');
  await tick();
  assert.equal(later.list()[0].error, 'pane gone', 'kept with the reason');

  const item = later.add('local/w1:p1', 'never');
  assert.equal(later.cancel(item.id), true);
  assert.equal(later.cancel(item.id), false);
  fleet.emit('change');
  await tick();
  assert.equal(later.list().length, 1, 'no new try right after a failure');

  fail = false;
  fleet.finish('done');
  await tick();
  assert.deepEqual(sent, ['now']);
  assert.deepEqual(later.list(), []);
  assert.throws(() => later.add('local/w1:p1', '   '), /Empty/);
  later.close();
});

test('closing a session drops what waits for it and its open task', async () => {
  const { Tasks } = await import('../src/orchestrator/tasks.js');
  const { tempDir } = await import('./helpers.js');
  const later = new Later({ fleet: fakeFleet('working'), send: async () => {} });
  later.add('local/w1:p1', 'one');
  later.drop('local/w9:p9');
  assert.equal(later.list().length, 1);
  later.drop('local/w1:p1');
  assert.deepEqual(later.list(), []);
  later.close();

  const tasks = new Tasks(`${tempDir('vicar-tasks-')}/tasks.json`);
  const done = tasks.create({ sessionId: 'a', sessionLabel: 'x', text: 'done before' });
  done.state = 'done';
  tasks.create({ sessionId: 'a', sessionLabel: 'x', text: 'open' });
  tasks.create({ sessionId: 'b', sessionLabel: 'x', text: 'other' });
  tasks.closed('a');
  assert.deepEqual(tasks.recent().map((t) => t.text), ['other', 'done before']);
});

test('a restart keeps waiting prompts, but they go out only once you say so', async () => {
  const { tempDir } = await import('./helpers.js');
  const file = `${tempDir('vicar-later-')}/later.json`;
  const sent = [];
  const send = async (_s, text) => sent.push(text);
  const before = new Later({ fleet: fakeFleet('working'), send, file });
  before.add('local/w1:p1', 'one');
  before.add('local/w1:p1', 'two');
  before.close();

  const fleet = fakeFleet('idle');
  const later = new Later({ fleet, send, file });
  fleet.emit('change');
  await tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(later.list().map((i) => [i.text, i.held]), [['one', true], ['two', true]]);
  assert.equal(later.release('nope'), false);
  assert.equal(later.release(later.list()[0].id), true);
  await tick();
  assert.deepEqual(sent, ['one']);
  assert.equal(later.cancel(later.list()[0].id), true);
  later.close();
  assert.deepEqual(new Later({ fleet, send, file }).list(), [], 'what was sent or cancelled does not come back');

  const fs = await import('node:fs');
  fs.writeFileSync(file, '{ broken');
  assert.deepEqual(new Later({ fleet, send, file }).list(), []);
});

test('an agent at its usage limit gets the next prompt only after the reset', async () => {
  const fleet = fakeFleet('working');
  const sent = [];
  let until = Date.now() + 120;
  let looks = 0;
  const later = new Later({ fleet, send: async (_s, text) => sent.push(text), limit: async () => (looks++, until) });
  later.add('local/w1:p1', 'go on', { task: true });
  fleet.finish('idle');
  await tick();
  assert.deepEqual(sent, []);
  assert.equal(later.list()[0].waitUntil, until);
  for (let i = 0; i < 5; i++) fleet.emit('change');
  await tick();
  assert.equal(looks, 1, 'no look at the screen for every change meanwhile');
  let item = null;
  later.once('sent', (e) => (item = e.item));
  for (let i = 0; i < 100 && !item; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(item?.task, true);
  assert.deepEqual(sent, ['go on']);

  // Cancelled while Vicar looks: not sent. A screen that cannot be read holds nothing up.
  fleet.finish('done');
  later.limit = async () => {
    later.cancel(later.list()[0].id);
    return null;
  };
  later.add('local/w1:p1', 'never mind');
  await tick();
  later.limit = async () => {
    throw new Error('offline');
  };
  fleet.finish('done');
  later.add('local/w1:p1', 'still goes');
  await tick();
  assert.deepEqual(sent, ['go on', 'still goes']);
  later.close();
});
