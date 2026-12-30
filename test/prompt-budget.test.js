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
    fleet: { resolve: (id) => ({ session: { id, agent: 'claude', machine: 'dev', cwd: '/srv/shop', status: 'idle' }, thread, machine: { id: 'local', call: async (_m, p) => (sent.push(p), { turn: 'r' }) } }) },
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
