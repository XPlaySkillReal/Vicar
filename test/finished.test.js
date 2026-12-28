// A session that is done never ends unheard: each cause that kept it from the orchestrator.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { WebSocket } from 'ws';
import { cleanUp, dir, fakeWorld, startVicar, until } from './app-helpers.js';

let world;
let v;
let o; // the orchestrator, whose own agent does nothing
let told; // [{ text, session }] that reached its agent
let fail = null; // what the orchestrator's agent dies of
let Orchestrator;

async function start() {
  v = await startVicar(world);
  await v.signIn();
}
before(async () => {
  ({ Orchestrator } = await import('../src/orchestrator/orchestrator.js'));
  const { start: begin } = Orchestrator.prototype;
  Orchestrator.prototype.start = function (...a) {
    o = this;
    Object.assign(o.brain, {
      state: { threadId: 'own' },
      ensure: async () => ({}),
      turnCount: () => 1,
      isTurn: () => true,
      label: () => 'Own',
      status: () => 'idle',
      sessionId: () => null,
      thread: () => null,
      turn: async ({ content }) => {
        if (fail) throw fail;
        told.push(content);
      },
    });
    return begin.apply(this, a);
  };
  told = [];
  world = await fakeWorld();
  await start();
});
beforeEach(() => {
  told = [];
  fail = null;
});
after(async () => {
  await v.stop();
  await cleanUp(world);
});

const listed = async (id) => (await v.api('GET', '/api/bootstrap')).body.fleet.tree.flatMap((m) => m.threads).find((t) => t.id === id);
const send = (id, text) => v.api('POST', `/api/threads/${encodeURIComponent(id)}/send`, { text });
const ends = (id) => told.join('\n').split('\n').filter((l) => l.includes(`(thread ${id}) finished`)).length;
const thread = async (more) => {
  const id = await world.thread({ cwd: dir, ...more });
  await until(() => listed(id));
  return id;
};
const driver = (id) => until(() => world.drivers.findLast((d) => d.thread.id === id.split('/')[1] && d.finish));

/** Its loop has to notice before it may start anew. */
const offline = async (m) => {
  m.stop();
  await new Promise((r) => setTimeout(r, 50));
};

test('two turns that end shortly after another are both told about', async () => {
  const id = await thread({ text: 'one' });
  await until(() => ends(id) === 1);
  await send(id, 'two');
  await until(() => ends(id) === 2);
});

test('a look at a thread at work does not swallow its end; a look at the end does', async () => {
  const id = await thread({ text: 'hold' });
  const d = await driver(id);
  const run = (name, args) => o.runToolForTurn(null, name, args);
  assert.match((await run('read_thread', { thread: id })).text, /working/);
  d.finish();
  await until(() => ends(id) === 1);

  await send(id, 'hold');
  const again = await until(() => world.got(id).length === 2 && d);
  const waiting = run('wait_for_thread', { thread: id, seconds: 5 });
  await new Promise((r) => setTimeout(r, 100));
  again.finish();
  await waiting;
  const { turn } = world.get(id).read().items.findLast((i) => i.type === 'turn');
  assert.equal(o.sawEnd(turn), true);
});

test('a wait right after a message waits for the turn it began', async () => {
  const id = await thread();
  const machine = o.fleet.get('local');
  await machine.call('thread.send', { thread: id.split('/')[1], text: 'hold' });
  assert.equal(o.fleet.sessions().find((s) => s.id === id).status, 'working');
  (await driver(id)).finish();
});

test('subagents in the background are done and the agent says nothing about it', async () => {
  const id = await thread({ text: 'background' });
  await driver(id);
  const t = world.get(id);
  await until(() => !t.turn);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(ends(id), 0, 'not over yet');
  t.settleMs = 20;
  t.item({ id: 'bg', status: 'done' });
  await until(() => ends(id) === 1);
  // One that goes on by itself is told about once.
  await send(id, 'background');
  const d = await until(() => world.got(id).length === 2 && !t.turn && world.drivers.findLast((x) => x.thread === t));
  d.finish();
  await until(() => ends(id) === 2);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(ends(id), 2);
});

test('a thread in a tab in the background is not being read', async () => {
  const id = await thread({ text: 'hold' });
  const ws = new WebSocket(v.url.replace('http', 'ws') + '/ws', { headers: { cookie: v.cookie(), origin: v.url } });
  await new Promise((resolve, reject) => ws.on('open', resolve).on('error', reject));
  const tell = (m) => ws.send(JSON.stringify(m));
  tell({ type: 'watch', thread: id });
  await until(() => world.get(id).watchers);
  (await driver(id)).finish();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(ends(id), 0, 'you see it yourself');
  tell({ type: 'hidden', hidden: true });
  await new Promise((r) => setTimeout(r, 50));
  await send(id, 'more');
  await until(() => ends(id) === 1);
  ws.close();
});

test('the orchestrator could not run: it hears of the end with its next turn, once', async () => {
  fail = Object.assign(new Error('at its limit'), { code: 'limited' });
  const one = await thread({ title: 'one', text: 'a' });
  await until(() => o.limited); // its turn failed
  const second = await thread({ title: 'two', text: 'b' }); // only a notice
  await until(async () => (await listed(second)).status !== 'working');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(told.length, 0);
  fail = null;
  o.say('hello');
  await until(() => told.length);
  assert.deepEqual([ends(one), ends(second)], [1, 1]);
  assert.match(told[0], /could not be reached[\s\S]*User: hello$/);
  await until(() => !o.busy);
  o.say('and now?');
  await until(() => told.length === 2);
  assert.doesNotMatch(told[1], /could not be reached/);
});

for (const [how, away] of [
  ['the connection was gone', async (work) => {
    const m = o.fleet.get('local');
    await offline(m);
    await work();
    m.start();
  }],
  ['Vicar was not running', async (work) => {
    await v.stop();
    await work();
    await start();
  }],
]) {
  test(`an end while ${how}: told about once, on this and on a machine reached from here`, async () => {
    const remote = path.join(process.env.VICAR_DATA_DIR, 'remote', 'far');
    fs.mkdirSync(remote, { recursive: true });
    fs.writeFileSync(path.join(remote, 'remote.json'), JSON.stringify({ label: 'far', host: '192.0.2.1', username: 'me', port: 22 }));
    o.fleet.syncRemotes();
    const old = await thread({ text: 'before' });
    await until(() => ends(old) === 1);
    const here = await thread({ title: 'here', text: 'hold' });
    const local = await world.thread({ title: 'there', cwd: dir, text: 'hold', via: { id: 'far', command: ['true'], args: {} } });
    const there = local.replace('local/', 'far/');
    await until(() => listed(there));
    const both = [await driver(here), await driver(there)];
    told = [];
    await away(async () => {
      both.forEach((d) => d.finish());
      await until(() => both.every((d) => !d.thread.turn));
    });
    await until(() => ends(here) && ends(there));
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual([ends(here), ends(there), ends(old)], [1, 1, 0]);
  });
}

test('a task made just before the connection went is closed at once', async () => {
  const id = await thread({ text: 'hold' });
  const d = await driver(id);
  const task = o.tasks.create({ sessionId: id, sessionLabel: 'x', text: 'Work' });
  const m = o.fleet.get('local');
  await offline(m);
  d.finish();
  m.start();
  await until(() => o.tasks.items.find((x) => x.id === task.id).state === 'done');
  await until(() => told.join().includes('finished the task "Work"'));
});
