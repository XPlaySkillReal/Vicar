// What the orchestrator costs before it did anything: its instructions and its
// tools go to its model with every call. More of either has to earn its place.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tempDir } from './helpers.js';

process.env.VICAR_DATA_DIR = path.join(tempDir(), 'data');
const { instructions } = await import('../src/orchestrator/prompt.js');
const { TOOLS } = await import('../src/orchestrator/toolset.js');
const { ToolRunner } = await import('../src/orchestrator/tools.js');

test('instructions and tools together stay under 13,000 characters', () => {
  const size = instructions({ language: 'English' }).length + JSON.stringify(TOOLS).length;
  assert.ok(size <= 13_000, `${size} characters`);
});

test('every tool that is offered is carried out, and none is named that is not there', async () => {
  const runner = new ToolRunner({ settings: { get: () => ({ orchestrator: {} }) }, fleet: { sessions: () => [], list: () => [], resolve: () => { throw new Error('No thread'); } }, confirm: async () => true });
  for (const { name } of TOOLS) {
    if (name === 'ask_user') continue; // the orchestrator's own
    const { text } = await runner.run(name, {}, { turnKind: 'user' });
    assert.doesNotMatch(text, /IMPL|Unknown tool/, name);
  }
  const names = new Set(TOOLS.map((t) => t.name));
  for (const [, word] of `${instructions()}\n${TOOLS.map((t) => t.description).join('\n')}`.matchAll(/\b([a-z]+_[a-z]+)\b/g)) assert.ok(names.has(word) || word === 'carry_out', word);
});

test('a thread whose cache is cold gets nothing until you chose it', async () => {
  const sent = [];
  const thread = { id: 't', status: 'idle', asks: [], queue: [], cache: { until: 1 }, context: { used: 90_000 } };
  const runner = new ToolRunner({
    settings: { get: () => ({ orchestrator: {} }) },
    fleet: { answer: (id, reply, send) => send(), resolve: (id) => ({ session: { id, agent: 'claude', machine: 'dev', cwd: '/srv/shop', status: 'idle' }, thread, machine: { id: 'local', call: async (_m, p) => (sent.push(p), { turn: 'r' }) } }) },
    tasks: { create: () => ({ id: 't1' }), drop() {} },
    confirm: async () => true,
  });
  const send = (more) => runner.run('work', { thread: 'local/t', prompt: 'go on', ...more }, { turnKind: 'user' });
  const held = await send();
  assert.match(held.text, /NOT sent[\s\S]*cold/);
  assert.equal(held.sent, false);
  assert.equal(sent.length, 0);
  assert.equal((await send({ anyway: true })).ok, true);
  assert.equal(sent.length, 1);
});

test('an answer without the id of the question goes to the only one that is open, never to one of two', async () => {
  const sent = [];
  const ask = (id, at) => ({ id, at, type: 'ask', kind: 'approval', title: 'rm build', detail: 'rm -rf build' });
  const thread = { id: 't', status: 'waiting', asks: [ask('q1', 5)], queue: [] };
  let confirmed = 0;
  const runner = new ToolRunner({
    settings: { get: () => ({ orchestrator: { confirmDangerous: true } }) },
    fleet: { answer: (id, reply, send) => send(), resolve: (id) => ({ session: { id, agent: 'claude', machine: 'dev', cwd: '/srv/shop' }, thread, machine: { id: 'local', call: async (m, p) => sent.push([m, p.ask]) } }) },
    confirm: async () => (confirmed++, true),
  });
  const allow = (turnAt) => runner.run('answer', { thread: 'local/t', decision: 'allow' }, { turnKind: 'user', turnAt });
  assert.equal((await allow(9)).ok, true);
  assert.deepEqual([sent, confirmed], [[['thread.answer', 'q1']], 0]);
  await allow(1);
  assert.equal(confirmed, 1, 'asked after you spoke: you have to see it first');
  thread.asks.push(ask('q2', 6));
  assert.match((await allow(9)).text, /say in ask which question[^]*ask q1[^]*ask q2/);
  assert.equal(sent.length, 2);
  thread.asks.length = 0;
  assert.match((await allow(9)).text, /this thread asks nothing now\.$/);
});

test('a thread whose plan waits gets no message that could pass for the go-ahead', async () => {
  const sent = [];
  const thread = { id: 't', status: 'idle', asks: [], queue: [], proposed: { id: 'p', at: 1 } };
  const runner = new ToolRunner({
    settings: { get: () => ({ orchestrator: {} }) },
    fleet: { answer: (id, reply, send) => send(), resolve: (id) => ({ session: { id, agent: 'claude', machine: 'dev', cwd: '/srv/shop', status: 'idle' }, thread, machine: { id: 'local', call: async (m, p) => (sent.push([m, p]), { turn: 'r' }) } }) },
    tasks: { create: () => ({ id: 't1' }), drop() {}, renew() {} },
    confirm: async () => true,
  });
  const held = await runner.run('work', { thread: 'local/t', prompt: 'Approved, carry it out' }, { turnKind: 'user' });
  assert.match(held.text, /NOT sent[^]*carry_out[^]*ask about it[^]*with plan/);
  assert.deepEqual([held.sent, sent.length], [false, 0]);
  assert.equal((await runner.run('work', { thread: 'local/t', prompt: 'Why this step?', plan: true }, { turnKind: 'user' })).ok, true);
  assert.equal((await runner.run('answer', { thread: 'local/t', carry_out: 'here' }, { turnKind: 'user' })).ok, true);
  assert.deepEqual(sent.map(([m]) => m), ['thread.update', 'thread.send', 'thread.implement']);
  assert.equal(sent[0][1].plan, true, 'a question is no go-ahead');
});
