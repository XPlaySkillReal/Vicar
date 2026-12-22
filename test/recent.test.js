// What the orchestrator reads of a Claude session: the transcript, not one screenful.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';
import { readRecent, readReply } from '../src/herdr/recent.js';

const ID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const row = (type, content) => JSON.stringify({ type, message: { role: type, content } }) + '\n';
const said = (text) => row('assistant', [{ type: 'text', text }]);

function setup(t, rows, { status = 'idle', screen = '  line 60\n❯', agent = 'claude' } = {}) {
  const home = tempDir();
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  t.after(() => {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const file = path.join(home, 'projects', 'p', `${ID}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (rows) fs.writeFileSync(file, rows.join(''));
  const machine = {
    def: { kind: 'local' },
    snapshot: { agents: [{ pane_id: 'p1', agent, agent_status: status, agent_session: { kind: 'id', value: ID } }] },
    call: async () => ({ read: { text: screen } }),
  };
  return { machine, file };
}

const LONG = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n');

test('a long answer of Claude Code is reported from its first line, not only what fits the screen', async (t) => {
  const { machine } = setup(t, [row('user', 'Old one'), said('Old answer'), row('user', 'Explain it'), said(LONG)]);
  let seen = '';
  const reply = await readReply(machine, 'p1', { agent: 'claude', onScreen: (s) => (seen = s) });
  assert.match(reply.text, /^line 1\b/);
  assert.match(reply.text, /line 60$/);
  assert.doesNotMatch(reply.text, /Old answer/);
  assert.match(seen, /line 60/, 'the screen still tells about limits');
});

test('a last message written a moment late is waited for; without one the screen counts', async (t) => {
  const { machine, file } = setup(t, [row('user', 'Explain it')], { screen: '❯ Explain it\n\n● From the screen.\n' });
  setTimeout(() => fs.appendFileSync(file, said('From the transcript.')), 20);
  assert.equal((await readReply(machine, 'p1', { agent: 'claude', retryMs: 25 })).text, 'From the transcript.');
  fs.writeFileSync(file, row('user', 'Explain it'));
  assert.equal((await readReply(machine, 'p1', { agent: 'claude', retryMs: 1 })).text, 'From the screen.');
});

test('reading a session: as many lines as asked for, and the dialog on its screen', async (t) => {
  const { machine } = setup(t, [row('user', 'Explain it'), said(LONG)], { status: 'blocked', screen: 'Run npm test?\n❯ 1. Yes\n  2. No' });
  const text = await readRecent(machine, 'p1', { lines: 40 });
  assert.match(text, /^\s*line 21\n/);
  assert.match(text, /line 60\n--- end of its screen now ---\nRun npm test\?\n❯ 1\. Yes/);
});

test('a file larger than the first window is read further back when the lines need it', async (t) => {
  const { machine } = setup(t, [row('user', 'Start here'), ...Array.from({ length: 5 }, (_, i) => said(`${i} ${'x'.repeat(100_000)}`))]);
  assert.match(await readRecent(machine, 'p1', { lines: 50 }), /^❯ Start here/);
});

test('other agents, and Claude without a transcript, are read from the terminal', async (t) => {
  const codex = setup(t, [said('not this')], { agent: 'codex', screen: 'terminal' });
  assert.equal(await readRecent(codex.machine, 'p1'), 'terminal');
  const none = setup(t, null, { screen: 'terminal' });
  assert.equal(await readRecent(none.machine, 'p1'), 'terminal');
});
