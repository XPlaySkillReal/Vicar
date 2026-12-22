// Whether a Claude session's prompt cache is warm, and the question before a
// message goes to an orchestrator whose cache is cold.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';
import { CacheWatch, cacheFrom } from '../src/herdr/cache.js';
import { heldAnswer } from '../src/orchestrator/confirm.js';
import { Orchestrator } from '../src/orchestrator/orchestrator.js';

const HOUR = 3600e3;
const ID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const T0 = Date.parse('2026-01-02T10:00:00Z');
const answer = (at, { read = 0, h1 = 0, m5 = 0, ...extra } = {}) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: new Date(at).toISOString(),
    message: { role: 'assistant', content: [], usage: { input_tokens: 2, cache_read_input_tokens: read, cache_creation_input_tokens: h1 + m5, cache_creation: { ephemeral_1h_input_tokens: h1, ephemeral_5m_input_tokens: m5 } } },
    ...extra,
  });
const compacted = JSON.stringify({ type: 'system', subtype: 'compact_boundary' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('the last answer tells how long the cache lives', () => {
  assert.deepEqual(cacheFrom([answer(T0, { h1: 900 }), answer(T0 + 5000, { read: 900, h1: 98 }), ''].join('\n')), { at: T0 + 5000, ttl: HOUR, tokens: 1000 });
  assert.equal(cacheFrom(answer(T0, { read: 10, m5: 5 })).ttl, 300e3);
  // An answer that only read: the lifetime comes from the one before.
  assert.deepEqual(cacheFrom([answer(T0, { h1: 900 }), answer(T0 + 9000, { read: 900 })].join('\n')), { at: T0 + 9000, ttl: HOUR, tokens: 902 });
  // Subagents, errors without usage and half lines do not count.
  assert.equal(cacheFrom([answer(T0, { h1: 5 }), answer(T0 + 1, { h1: 5, isSidechain: true }), answer(T0 + 2), '{"type":"assistant","message":{"usage"'].join('\n')).at, T0);
  assert.equal(cacheFrom('{"type":"user"}\n'), null);
  // Compacted since: what is cached is no longer the conversation.
  assert.deepEqual(cacheFrom([answer(T0, { h1: 5 }), compacted].join('\n')), { compacted: true });
  assert.equal(cacheFrom([compacted, answer(T0, { h1: 5 })].join('\n')).at, T0);
});

test('the watch follows sessions, turns and new conversations', async () => {
  const home = tempDir('vicar-cache-');
  const awake = setInterval(() => {}, 1000); // the watch's own timers do not keep a process running
  const old = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  try {
    const folder = path.join(home, 'projects', 'shop');
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, `${ID}.jsonl`);
    fs.writeFileSync(file, answer(T0, { h1: 500 }) + '\n');
    const agent = { pane_id: 'p1', agent: 'claude', agent_status: 'idle', agent_session: { kind: 'id', value: ID } };
    const machine = { id: 'local', def: { kind: 'local' }, snapshot: { agents: [agent, { pane_id: 'p2', agent: 'codex' }] } };
    const fleet = Object.assign(new EventEmitter(), { list: () => [machine] });
    const watch = new CacheWatch({ fleet, settleMs: 20 });
    const change = () => new Promise((r) => watch.once('change', r));

    let next = change();
    fleet.emit('change');
    assert.deepEqual(await next, { 'local/p1': { at: T0, ttl: HOUR, tokens: 502, expiresAt: T0 + HOUR } });

    // A turn: warm the moment it ends, exact once the transcript is read.
    agent.agent_status = 'working';
    fleet.emit('change');
    await sleep(60);
    const at = Date.now() - 1000;
    fs.appendFileSync(file, answer(at, { read: 502, h1: 98 }) + '\n');
    agent.agent_status = 'idle';
    fleet.emit('change');
    assert.ok(watch.get('local/p1').expiresAt > Date.now());
    await sleep(80);
    assert.deepEqual([watch.get('local/p1').at, watch.get('local/p1').tokens], [at, 602]);

    // /clear: another conversation without an answer yet.
    agent.agent_session = { kind: 'id', value: ID.replace('0f', '1f') };
    fleet.emit('change');
    assert.equal(watch.get('local/p1'), null);
    machine.snapshot.agents = [];
    fleet.emit('change');
    assert.deepEqual(watch.list(), {});
  } finally {
    clearInterval(awake);
    if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = old;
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
  o.on('speech.say', (s) => spoken.push(s.text));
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
