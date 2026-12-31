// The orchestrator as a thread of its own: a fake agent plays it (it calls
// Vicar's tools like a real one), and the real host, Fleet, Orchestrator and
// tools do the rest.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { dir, fakeWorld, until } from './app-helpers.js';

const { Settings } = await import('../src/config.js');
const { Fleet } = await import('../src/fleet/fleet.js');
const { Tasks } = await import('../src/orchestrator/tasks.js');
const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');

test('at its usage limit the orchestrator says so once, then what is planned is only shown until it answers again', async () => {
  const o = new Orchestrator({ settings: { get: () => ({ language: 'en', orchestrator: {} }) }, fleet: { asks: () => [], get: () => null, list: () => [], sessions: () => [] }, tasks: {} });
  const turns = [];
  let limited = true;
  o.buildContent = (item) => item.text;
  o.placeFiles = async () => '';
  Object.assign(o.brain, {
    ensure: async () => {},
    turnCount: () => 1,
    turn: async ({ content }) => {
      turns.push(content);
      if (limited) throw Object.assign(new Error('at its limit'), { code: 'limited' });
    },
  });
  const idle = async () => {
    await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 200 && (o.busy || o.queue.length); i++) await new Promise((r) => setTimeout(r, 5));
  };
  const wake = (text) => o.runPlan({ what: text, run: { do: 'wake', text } });
  await wake('one');
  await idle();
  assert.equal(o.canWake(), false);
  await wake('two');
  await idle();
  assert.deepEqual(turns, ['[Vicar] You planned this for now: one']);
  assert.equal(o.transcript.at(-1).text, 'two');
  assert.equal(o.transcript.filter((e) => e.state === 'error').length, 1);
  // What you write is always tried.
  limited = false;
  await o.runTurn({ kind: 'user', text: 'hello', source: 'text' });
  assert.equal(o.canWake(), true);
});

test('the conversation is still there after a restart; an answer it cut off counts as stopped', () => {
  const file = path.join(dir, 'transcript.json');
  const make = () => new Orchestrator({ settings: { get: () => ({ language: 'en', orchestrator: {} }) }, fleet: {}, tasks: {}, file });
  const first = make();
  first.addEntry({ role: 'user', text: 'hello' });
  first.addEntry({ role: 'assistant', text: 'Hi', state: 'done' });
  first.addEntry({ role: 'assistant', text: 'I am just', state: 'streaming' });
  first.stop();
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
  assert.deepEqual(make().transcript.map((e) => [e.text, e.state]), [['hello', undefined], ['Hi', 'done'], ['I am just', 'cancelled']]);
  fs.writeFileSync(file, 'not json');
  assert.deepEqual(make().transcript, []);
});

const world = await fakeWorld();
after(() => world.close());

// What the agent of the orchestrator's thread does with a message.
const { Driver } = world.agents.get('claude');
const plain = Driver.prototype.send;
Driver.prototype.send = async function send({ text }) {
  const t = this.thread;
  if (t.meta.role !== 'orchestrator') return plain.call(this, { text });
  this.got.push(text);
  t.session('s1');
  const tool = (name, args) => world.host.callTool(t, name, args);
  const say = (id, words) => {
    t.item({ id: `${id}-${this.got.length}`, type: 'text', text: '', streaming: true });
    t.delta(`${id}-${this.got.length}`, 'text', words);
    t.item({ id: `${id}-${this.got.length}`, text: words, streaming: undefined });
  };
  if (text.includes('what runs')) say('a', `I see: ${(await tool('look', { thread: 'api' })).text.split('\n')[0].split(' | ')[2]}`);
  else if (text.includes('delete it')) {
    say('a', 'One moment.');
    say('b', (await tool('thread', { do: 'delete', threads: ['api'] })).text);
  } else if (text.includes('at the limit')) return void t.turnEnded({ state: 'error', error: 'Quota reached', code: 'limit', until: Date.now() + 3 * 86_400_000 });
  else if (text.includes('hang')) return void (await new Promise(() => {}));
  else say('a', 'Hello from the agent.');
  await t.turnEnded();
};

test('the orchestrator is a thread of its own and acts through its tools', async () => {
  const api = await world.thread({ agent: 'codex', title: 'api' });
  const settings = new Settings(path.join(dir, 'settings.json'));
  settings.update({ orchestrator: { agent: 'claude', models: { claude: 'haiku' }, language: 'German' } });
  const fleet = new Fleet({ vault: Object.assign(new EventEmitter(), { unlocked: false }) });
  fleet.start();
  const make = () => new Orchestrator({ settings, fleet, tasks: new Tasks() });
  const orchestrator = make();
  let again = null;
  const say = (text) => {
    const done = new Promise((resolve) => orchestrator.once('transcript.done', resolve));
    orchestrator.say(text);
    return done;
  };
  try {
    await until(() => fleet.get('local')?.status === 'online');

    // The first message starts it, and comes with a snapshot of everything.
    let result = await say('hello');
    assert.equal(result.state, 'done', result.error);
    assert.equal(result.text, 'Hello from the agent.');
    const id = orchestrator.publicState().brainSession;
    const { meta } = world.get(id);
    assert.deepEqual([meta.agent, meta.model, meta.mode, meta.role, meta.toolkit], ['claude', 'haiku', 'ask', 'orchestrator', 'orchestrator']);
    assert.match(meta.system, /German/);
    assert.match(world.got(id)[0], /Threads \(id[\s\S]*"api"[\s\S]*User: hello/);
    assert.equal(orchestrator.publicState().brain, `Claude Code on ${fleet.get('local').label}`);

    // It is not one of the user's threads.
    assert.deepEqual(fleet.sessions().map((s) => s.id), [api]);
    assert.throws(() => fleet.resolve('Vicar'), /No thread/);

    // The next message: no repeated snapshot; tools show up in the transcript.
    result = await say('what runs here?');
    assert.equal(result.text, 'I see: "api"');
    assert.doesNotMatch(world.got(id)[1], /Threads \(id/);
    const entry = orchestrator.transcript.find((e) => e.id === result.id);
    assert.deepEqual(entry.tools.map((t) => [t.name, t.state]), [['look', 'ok']]);

    // A call that comes outside of a turn has no turn's rights; other threads have none at all.
    const kinds = [];
    const { run } = orchestrator.runner;
    orchestrator.runner.run = (name, args, hooks) => (kinds.push(hooks.turnKind), run.call(orchestrator.runner, name, args, hooks));
    await say('what runs now?');
    assert.equal((await world.host.callTool(world.get(id), 'look', { thread: 'api' })).ok, true);
    assert.deepEqual(kinds, ['user', undefined]);
    assert.equal((await world.host.callTool(world.get(api), 'look', { thread: 'api' })).ok, false);

    // What cannot be undone asks first, and the answer comes in parts.
    orchestrator.once('confirm.request', (c) => (assert.match(c.title, /^Delete .*api/), orchestrator.resolveConfirm(c.id, false)));
    result = await say('delete it');
    assert.match(result.text, /^One moment\. The user declined/);
    assert.ok(world.get(api));

    // At its usage limit: each message of yours is tried, and none stays in the queue to run days later.
    for (const n of [5, 6]) {
      result = await say('at the limit');
      assert.equal(result.state, 'error');
      assert.match(result.error, /itself is at its usage limit: “Quota reached”/);
      assert.deepEqual([world.got(id).length, world.get(id).meta.queue], [n, []]);
    }
    assert.equal((await say('and now?')).text, 'Hello from the agent.');

    // Its agent does not take it for another reason: no word of a limit, and it does not run later either.
    const { 'thread.send': send, 'thread.sendQueued': sendQueued } = world.host.methods;
    world.host.methods['thread.send'] = () => (world.get(id).meta.queue.push({ id: 'u_busy', text: 'x', at: Date.now() }), { queued: 'u_busy' });
    world.host.methods['thread.sendQueued'] = () => false;
    result = await say('are you there?');
    Object.assign(world.host.methods, { 'thread.send': send, 'thread.sendQueued': sendQueued });
    assert.match(result.error, /was still busy and did not take the message/);
    assert.deepEqual([orchestrator.canWake(), world.get(id).meta.queue], [true, []]);

    // Stopped in the middle.
    const hanging = say('hang');
    await until(() => world.got(id).length === 8);
    orchestrator.cancel();
    assert.equal((await hanging).state, 'cancelled');
    await until(() => !world.get(id).turn);

    // Its conversation outlasts a restart of Vicar.
    orchestrator.stop();
    again = make();
    await again.brain.ensure();
    assert.equal(again.brain.sessionId(), id);

    // An agent that is not there: a clear error, and nothing pretends to run.
    settings.update({ orchestrator: { agent: 'opencode' } });
    await assert.rejects(again.brain.ensure(), /opencode/);
    assert.equal(again.brain.state, null);

    // Picked while another one still starts: the last choice is what runs.
    settings.update({ orchestrator: { agent: 'claude' } });
    const first = again.brain.ensure();
    settings.update({ orchestrator: { agent: 'codex' } });
    await Promise.all([first, again.brain.ensure()]);
    assert.equal(again.publicState().brainKind, 'codex');
    assert.equal(again.publicState().brain, `Codex on ${fleet.get('local').label}`);

    // A machine that is not there: the agent from before does not pass for the chosen one.
    settings.update({ orchestrator: { machine: 'gone' } });
    again.startBrain({ force: true });
    await until(() => !again.brainStarting);
    const failed = again.publicState();
    assert.deepEqual([failed.brain, failed.brainKind], [null, null]);
    assert.match(failed.brainError, /machine chosen for the orchestrator is gone/);
    settings.update({ orchestrator: { machine: 'local' } });

    // Another agent: a new thread, the old one goes. "New conversation" ends it, too.
    settings.update({ orchestrator: { agent: 'codex' } });
    await again.brain.ensure();
    const next = again.brain.sessionId();
    assert.equal(world.get(next).meta.agent, 'codex');
    await until(() => !world.host.threads.has(id.replace('local/', '')));
    await again.brain.reset();
    assert.deepEqual([...world.host.threads.keys()], [api.replace('local/', '')]);
  } finally {
    orchestrator.stop();
    again?.stop();
    fleet.stopAll();
  }
});

test('what an agent asked is one line in the conversation, with your answer once there is one', () => {
  const o = new Orchestrator({ settings: { get: () => ({ language: 'en', orchestrator: {} }) }, fleet: { asks: () => [], get: () => null, list: () => [], sessions: () => [] }, tasks: {} });
  const heard = [];
  o.on('transcript.ask', (e) => heard.push(e.ask.state));
  const entry = o.tell('shop asks: Approve: x', { ask: { id: 'q1', session: 'local/t', kind: 'approval', state: 'open' } });
  assert.deepEqual(o.openAsks().map((a) => a.id), ['q1']);
  o.askOver('q1', { decision: 'deny', message: 'no' });
  o.askOver('q1'); // its thread let go of it, which is no news
  o.askOver('other');
  assert.deepEqual(heard, ['answered']);
  assert.deepEqual([entry.ask.state, entry.ask.reply.message, o.openAsks()], ['answered', 'no', []]);
  o.saveTranscript();
});
