// What Vicar keeps of a server's threads, when answers and events cross.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { tempDir } from './helpers.js';

process.env.VICAR_DATA_DIR = tempDir();
const { Machine } = await import('../src/fleet/machine.js');

const thread = (id, updated, status) => ({ id, agent: 'claude', updated, status, asks: [] });

/** A machine whose host is played here: `reply[method]` gives the messages to send, all in one chunk. */
async function connected(reply) {
  const stream = new Duplex({
    read() {},
    write(line, _enc, done) {
      const { id, method } = JSON.parse(line);
      const out = reply[method]?.(id) ?? [{ id, result: null }];
      this.push(out.map((m) => `${JSON.stringify(m)}\n`).join(''));
      done();
    },
  });
  const machine = new Machine({ id: 'm', label: 'm', kind: 'local' }, { transport: () => ({ connect: async () => {}, open: async () => stream, close: () => stream.destroy() }) });
  const online = new Promise((r) => machine.on('status', (s) => s.status === 'online' && r()));
  machine.start();
  await online;
  return machine;
}

test('an answer that is older than an event does not undo it', async () => {
  let messages;
  const machine = await connected({
    hello: (id) => [{ id, result: { threads: [], limits: [] } }],
    'thread.get': (id) => messages(id),
  });
  const get = async (id, list) => {
    messages = list;
    await machine.call('thread.get', { thread: id });
    return machine.all.get(id)?.status;
  };
  const event = (t) => ({ event: 'thread', data: t });
  try {
    const [working, done] = [thread('a', 1, 'working'), thread('a', 2, 'idle')];
    assert.equal(await get('a', (id) => [{ id, result: working }]), 'working', 'known at once');
    assert.equal(await get('a', (id) => [{ id, result: working }, event(done)]), 'idle', 'the end right behind the answer');
    assert.equal(await get('a', (id) => [event(done), { id, result: working }]), 'idle', 'the end before it');
    assert.equal(await get('a', (id) => [{ id, result: thread('a', 2, 'working') }, event(done)]), 'idle', 'in the same millisecond');
    assert.equal(await get('a', (id) => [event(done), { id, result: thread('a', 3, 'working') }]), 'working', 'a newer answer counts');
    assert.equal(await get('a', (id) => [{ id, result: working }, { event: 'gone', data: { thread: 'a' } }]), undefined, 'a deleted one stays away');
    assert.equal(machine.calls.size, 0);
  } finally {
    machine.stop();
  }
});

test('what happens while Vicar connects counts more than the first list', async () => {
  const machine = await connected({
    hello: (id) => [
      { id, result: { threads: [thread('a', 1, 'working'), thread('b', 1, 'idle'), thread('c', 1, 'idle')], limits: [] } },
      { event: 'thread', data: thread('a', 2, 'idle') },
      { event: 'thread', data: thread('new', 2, 'working') },
      { event: 'gone', data: { thread: 'b' } },
    ],
  });
  try {
    assert.deepEqual([...machine.all.values()].map((t) => `${t.id} ${t.status}`).sort(), ['a idle', 'c idle', 'new working']);
  } finally {
    machine.stop();
  }
});
