// Whether a Claude session's prompt cache is warm, and the question before a
// message goes to an orchestrator whose cache is cold.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';
import { CacheWatch, START_LIFETIME, foundInCache, lastAnswer, lifetimeFrom } from '../src/herdr/cache.js';
import { heldAnswer } from '../src/orchestrator/confirm.js';
import { Orchestrator } from '../src/orchestrator/orchestrator.js';

const HOUR = 3600e3;
const MIN = 60e3;
const ID = '0f1e2d3c-4b5a-4968-8776-655443322110';
let made = 0;
// Claude's own time and lifetime are nonsense here: Vicar must not use them.
const answer = (read, written, extra = {}) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: '2001-01-01T00:00:00Z',
    message: { id: `m${++made}`, model: 'opus', content: [], usage: { input_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: written, cache_creation: { ephemeral_5m_input_tokens: written } } },
    ...extra,
  }) + '\n';
const compacted = JSON.stringify({ type: 'system', subtype: 'compact_boundary' }) + '\n';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('the size of the conversation comes from its last answer', () => {
  const a = answer(0, 900);
  const id = `m${made}`;
  assert.deepEqual(lastAnswer(a), { tokens: 900, model: 'opus', answer: id });
  // Subagents, answers without usage and half lines do not count.
  assert.equal(lastAnswer(a + answer(5, 5, { isSidechain: true }) + answer(0, 0) + '{"type":"assistant","message":{"usage"').answer, id);
  assert.equal(lastAnswer('{"type":"user"}\n'), null);
  assert.deepEqual(lastAnswer(a + compacted), { compacted: true });
});

test('whether the cache survived a pause shows in the next answer', () => {
  const before = { tokens: 100000, model: 'opus' };
  assert.equal(foundInCache(answer(99000, 2000) + answer(0, 100000), before), true);
  assert.equal(foundInCache(answer(19000, 83000), before), false);
  assert.equal(foundInCache(answer(65000, 40000), before), null);
  // Another reason to miss, or too small to tell from what all sessions share.
  assert.equal(foundInCache(compacted + answer(19000, 9000), before), null);
  assert.equal(foundInCache(answer(0, 100000), { ...before, model: 'haiku' }), null);
  assert.equal(foundInCache(answer(19000, 2000), { ...before, tokens: 20000 }), null);
  assert.equal(foundInCache('', before), null);
});

test('the lifetime follows the measured pauses', () => {
  const s = (hit, ...min) => min.map((m) => ({ ms: m * MIN, hit }));
  assert.equal(lifetimeFrom([]), START_LIFETIME);
  // Fits the start value, odd ones included.
  assert.equal(lifetimeFrom([...s(true, 5, 20, 50), ...s(false, 90, 200)]), START_LIFETIME);
  assert.equal(lifetimeFrom([...s(true, 5, 20, 50), ...s(false, 12)]), START_LIFETIME);
  // Clearly shorter, or longer.
  assert.equal(lifetimeFrom([...s(true, 3, 4), ...s(false, 6, 10, 30)]), 5 * MIN);
  assert.equal(lifetimeFrom([...s(true, 80, 100, 110), ...s(false, 130)]), 120 * MIN);
  // It changed: the newer pauses win.
  assert.equal(lifetimeFrom([...s(true, ...Array(20).fill(40)), ...s(false, ...Array(25).fill(8)), ...s(true, 4)]), 6 * MIN);
});

/** A herdr machine with one Claude session, its transcript and a clock to turn. */
function world() {
  const home = tempDir('vicar-cache-');
  const old = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  fs.mkdirSync(path.join(home, 'projects', 'shop'), { recursive: true });
  const file = path.join(home, 'projects', 'shop', `${ID}.jsonl`);
  const agent = { pane_id: 'p1', agent: 'claude', agent_status: 'idle', agent_session: { kind: 'id', value: ID } };
  const machine = { id: 'local', status: 'online', def: { kind: 'local' }, snapshot: { agents: [agent, { pane_id: 'p2', agent: 'codex' }] } };
  const awake = setInterval(() => {}, 1000); // the watch's own timers do not keep a process running
  const w = { file, agent, machine, t: Date.now() };
  // Until the transcript has been read, however busy the computer is.
  const settled = async (done) => {
    for (let i = 0; i < 500 && !done(w.watch.sessions.get('local/p1')); i++) await sleep(10);
    assert.ok(done(w.watch.sessions.get('local/p1')), 'the watch did not settle');
  };
  w.start = () => {
    w.fleet = Object.assign(new EventEmitter(), { list: () => [machine] });
    w.watch = new CacheWatch({ fleet: w.fleet, file: path.join(home, 'cache.json'), settleMs: 10, now: () => w.t });
    w.fleet.emit('change');
    return settled((s) => s?.info);
  };
  w.status = (st) => {
    agent.agent_status = st;
    w.fleet.emit('change');
  };
  w.turn = async (line, ms = 5000) => {
    w.status('working');
    w.t += ms;
    if (line) fs.appendFileSync(file, line);
    w.status('idle');
    await settled((s) => s && !s.ended);
  };
  w.get = () => w.watch.get('local/p1');
  w.end = () => {
    clearInterval(awake);
    if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = old;
  };
  return w;
}

test('Vicar measures with its own clock, and learns from pauses', async () => {
  const w = world();
  try {
    fs.writeFileSync(w.file, answer(0, 100000));
    const written = Date.now() - 3 * HOUR;
    fs.utimesSync(w.file, written / 1000, written / 1000);
    await w.start();
    // Never seen before: a guess from the file's age, marked as one.
    assert.ok(Math.abs(w.get().used - written) < 2000);
    assert.deepEqual([w.get().estimated, w.get().tokens, w.get().measured], [true, 100000, 0]);

    // A turn seen: exact. The estimated pause before it is no measurement.
    await w.turn(answer(0, 101000));
    assert.deepEqual([w.get().used, w.get().estimated, w.get().tokens, w.get().measured], [w.t, false, 101000, 0]);
    assert.equal(w.get().expiresAt, w.t + START_LIFETIME);

    // Pauses: still there after 4 minutes, gone after 6, 8 and 10.
    for (const [min, line] of [[4, answer(101000, 500)], [6, answer(18000, 84000)], [8, answer(18000, 85000)], [10, answer(18000, 86000)]]) {
      w.t += min * MIN;
      await w.turn(line + answer(103000, 100));
    }
    assert.deepEqual(w.watch.samples.local.map((x) => [x.ms / MIN, x.hit]), [[4, true], [6, false], [8, false], [10, false]]);
    assert.equal(w.get().lifetime, 5 * MIN);

    // Stopped before an answer came: the cache was not used.
    const { used } = w.get();
    w.t += 3 * MIN;
    await w.turn(null);
    assert.equal(w.get().used, used);

    // Vicar restarts: its measurements are still there, whatever the file's age.
    fs.appendFileSync(w.file, '{"type":"last-prompt"}\n');
    await w.start();
    assert.deepEqual([w.get().used, w.get().estimated, w.get().lifetime], [used, false, 5 * MIN]);

    // Compacted, then another conversation: nothing to say yet.
    await w.turn(compacted);
    assert.equal(w.get(), null);
    w.agent.agent_session = { kind: 'id', value: ID.replace('0f', '1f') };
    w.fleet.emit('change');
    assert.equal(w.get(), null);
    w.machine.snapshot.agents = [];
    w.fleet.emit('change');
    assert.deepEqual(w.watch.list(), {});
  } finally {
    w.end();
  }
});

test('answers to "send anyway or a new session?"', () => {
  for (const [said, language, want] of [
    ['Neue Sitzung.', 'de', 'new'], ['nein, starte bitte eine neue Session', 'de', 'new'], ['new session please', 'en', 'new'],
    ['Trotzdem senden', 'de', 'send'], ['Ja', 'de', 'send'], ['nein, keine neue Sitzung', 'de', 'send'], ['send it anyway', 'en', 'send'],
    ['Nein', 'de', 'discard'], ['abbrechen', 'de', 'discard'], ['cancel', 'en', 'discard'],
    ['mach eine neue Session in shop', 'de', null], ['und schau auch nach den Tests', 'de', null], ['', 'de', null],
  ]) assert.equal(heldAnswer(said, language), want, said);
});

function setup() {
  const cache = { info: { expiresAt: Date.now() - HOUR, tokens: 84000 }, get: (id) => (id === 'local/p9' ? cache.info : null) };
  const o = new Orchestrator({ settings: { get: () => ({ language: 'en', orchestrator: {} }) }, fleet: { setHidden() {}, get: () => null, list: () => [], sessions: () => [] }, tasks: {}, cache });
  o.brain.state = { machineId: 'local', paneId: 'p9', kind: 'claude' };
  const turns = [];
  const spoken = [];
  const log = [];
  o.runTurn = async (item) => (turns.push(item), log.push('turn'));
  o.brain.reset = async () => {
    o.brain.state = null;
    await sleep(20);
    log.push('closed');
  };
  o.on('speech.say', (s) => spoken.push(typeof s.text === 'function' ? s.text() : s.text));
  return { o, cache, turns, spoken, log };
}

test('a message to a cold orchestrator waits for your choice', async () => {
  const { o, cache, turns, spoken } = setup();
  o.pending.push({ id: 'a1', name: 'x.png' });
  o.say('look at the shop');
  await sleep(5);
  assert.equal(turns.length, 0);
  assert.match(spoken[0], /cold/);
  const held = o.publicState().held;
  assert.deepEqual([held.text, held.files, held.tokens], ['look at the shop', 1, 84000]);

  // Adding to it keeps it one message; a stale choice does nothing.
  o.say('and its tests');
  o.settleHeld('h_other', 'send');
  assert.equal(o.publicState().held.text, 'look at the shop\nand its tests');
  o.say('send it anyway', { source: 'voice' });
  await sleep(5);
  assert.deepEqual([turns.length, turns[0].text, turns[0].attachments.length, o.publicState().held], [1, 'look at the shop\nand its tests', 1, null]);

  // Not sent: the files go back to the tray.
  o.pending.push({ id: 'a2', name: 'y.png' });
  o.say('something');
  o.settleHeld(o.held.id, 'discard');
  await sleep(5);
  assert.deepEqual([turns.length, o.pending.length, o.publicState().held], [1, 1, null]);

  // Warm, or unknown (another agent): straight through.
  cache.info = { expiresAt: Date.now() + HOUR, tokens: 1 };
  o.say('warm');
  await sleep(5);
  cache.info = null;
  o.say('unknown');
  await sleep(5);
  assert.equal(turns.length, 3);
});

test('the held message starts the new session, once the old agent is gone', async () => {
  for (const choose of [(o) => o.settleHeld(o.held.id, 'new'), (o) => o.newConversation(), (o) => o.say('new session')]) {
    const { o, turns, log } = setup();
    o.say('look at the shop');
    choose(o);
    assert.equal(o.held, null);
    await sleep(50);
    assert.deepEqual(log, ['closed', 'turn']);
    assert.equal(turns[0].text, 'look at the shop');
  }
});

test('a task for a session with a cold cache is not sent: the orchestrator suggests a new session', async () => {
  const session = { id: 'local/w1:p2', machineId: 'local', machine: 'dev', paneId: 'w1:p2', agent: 'claude', name: 'shop', status: 'idle', cwd: '/home/me/shop' };
  const sent = [];
  const queued = [];
  const machine = { id: 'local', label: 'dev', call: async (method, args) => sent.push([method, args.text]) };
  const cache = { info: { expiresAt: Date.now() - HOUR, tokens: 84000 }, get: (id) => (id === session.id ? cache.info : null) };
  const o = new Orchestrator({
    settings: { get: () => ({ language: 'en', orchestrator: {} }) },
    fleet: { setHidden() {}, get: () => null, list: () => [], sessions: () => [session], resolve: () => ({ machine, session }) },
    tasks: { create: () => ({ id: 't_1' }) },
    later: { add: (id, text) => queued.push(text) },
    cache,
  });
  const vicar = (...argv) => o.runCliCommand(argv);

  for (const command of ['send', 'later']) {
    const { text } = await vicar(command, 'shop', 'fix the cart');
    assert.match(text, /^NOT sent: .*cold.*84k tokens/);
    assert.match(text, /start claude "\/home\/me\/shop" --machine local/);
    assert.match(text, /--anyway/);
  }
  assert.match((await vicar('send', 'shop', 'fix the cart', '--attach', 'a1')).text, /without --prompt, then use send with --attach/);
  assert.deepEqual([sent, queued], [[], []]);

  // The user wants that session all the same.
  assert.match((await vicar('send', 'shop', 'fix the cart', '--anyway')).text, /^Sent to/);
  await vicar('later', 'shop', 'then test it', '--anyway');
  assert.deepEqual([sent, queued], [[['agent.prompt', 'fix the cart']], ['then test it']]);

  // Its running turn renews the cache.
  session.status = 'working';
  await vicar('later', 'shop', 'working');
  session.status = 'done';
  // Warm, or unknown (another agent): straight through.
  cache.info = { expiresAt: Date.now() + HOUR, tokens: 84000 };
  await vicar('send', 'shop', 'warm');
  cache.info = null;
  await vicar('send', 'shop', 'unknown');
  assert.deepEqual([sent.slice(1).map((c) => c[1]), queued.slice(1)], [['warm', 'unknown'], ['working']]);
});
