// What the page works out without a DOM: the blocks of a conversation, the sums
// of the usage page. And an agent's question in words, for voice and phones.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tempDir } from './helpers.js';

process.env.VICAR_DATA_DIR = tempDir();
const { latestTodos, layout } = await import('../web/js/blocks.js');
const { niceMax, perDay, sumBy } = await import('../web/js/usage-sums.js');
const { limitName } = await import('../web/js/limits.js');
const { askTitle, choicesOf, describeAsk, replyFrom, replyText } = await import('../src/fleet/asks.js');
const { Usage } = await import('../src/fleet/usage.js');

let n = 0;
const item = (type, more = {}) => ({ id: `${type}${++n}`, type, turn: 'r1', ...(type === 'text' || type === 'user' ? { text: type } : {}), ...more });
const types = (blocks) => blocks.map((b) => b.type).join(' ');

test('while an agent works, everything is in its order, steps and subagents in groups', () => {
  const items = [item('user'), item('thinking', { text: 'hm' }), item('tool'), item('tool'), item('text'), item('subagent'), item('subagent'), item('tool'), item('ask', { state: 'open' }), item('text', { text: ' ' }), item('text', { hidden: true })];
  const blocks = layout(items);
  assert.equal(types(blocks), 'user steps text agents steps ask');
  assert.deepEqual(blocks.filter((b) => b.items).map((b) => b.items.length), [3, 2, 1]);
});

test('when it is done, its steps fold away: what is left are the answer, the plan and the files', () => {
  const work = [item('user'), item('text'), item('tool'), item('changes'), item('todos', { list: [] }), item('plan', { state: 'open' }), item('text', { text: 'answer' })];
  const [, worked, , last] = layout([...work, item('turn', { state: 'done', ms: 5 })]);
  assert.equal(types(layout([...work, item('turn', { state: 'done' })])), 'user worked plan text changes');
  assert.deepEqual([worked.steps, worked.ms, types(worked.blocks), last.item.text], [1, 5, 'text steps todos', 'answer']);
  // Nothing to fold: no line. One that failed says so all the same.
  assert.equal(types(layout([item('user'), item('text'), item('turn', { state: 'done' })])), 'user text');
  assert.equal(types(layout([item('user'), item('turn', { state: 'error' })])), 'user worked');
  // A message into the running turn: each part keeps its own answer.
  assert.equal(types(layout([item('user'), item('tool'), item('text'), item('user'), item('tool'), item('text'), item('turn', { state: 'done' })])), 'user worked text user worked text');
  // What comes between two turns stands alone.
  assert.equal(types(layout([item('user'), item('text'), item('turn', { state: 'done' }), item('notice', { turn: null }), item('user', { turn: 'r2' })])), 'user text notice user');
  assert.equal(latestTodos([item('text')]), null);
});

test('usage: sums by anything, days without use too, and a clean axis', () => {
  const row = (day, agent, cost) => ({ day, agent, cost, turns: 1, input: 1, output: 2, cacheRead: 3, cacheWrite: 4 });
  const rows = [row('2026-03-01', 'claude', 1), row('2026-03-03', 'codex', 5), row('2026-03-03', 'claude', 2)];
  assert.deepEqual(sumBy(rows, (r) => r.agent, 'cost').map((g) => [g.key, g.total]), [['codex', 5], ['claude', 3]]);
  assert.equal(sumBy(rows, () => 'all', 'tokens')[0].total, 30);
  const days = perDay(rows, 3, 'cost', new Date(2026, 2, 3, 12));
  assert.deepEqual(days.map((d) => [d.day, d.total]), [['2026-03-01', 1], ['2026-03-02', 0], ['2026-03-03', 7]]);
  assert.deepEqual(days[2].parts, { codex: 5, claude: 2 });
  assert.deepEqual([0, 0.03, 7, 11, 200, 201].map(niceMax), [1, 0.05, 10, 20, 200, 500]);
});

test('an approval and questions in words, as buttons, and back into a reply', () => {
  const approval = { kind: 'approval', title: 'Delete the build', detail: 'rm -rf build', always: true, reason: 'outside' };
  assert.match(describeAsk(approval), /Delete the build\nrm -rf build\nReason: outside[\s\S]*always/);
  assert.equal(askTitle(approval), 'Approve: Delete the build');
  assert.deepEqual(choicesOf(approval).map((c) => c.reply.decision), ['allow', 'always', 'deny']);
  assert.deepEqual(replyFrom(approval, { decision: 'deny', message: 'later' }), { decision: 'deny', message: 'later' });
  assert.throws(() => replyFrom({ ...approval, always: false }, { decision: 'always' }), /only allow or deny/);
  assert.throws(() => replyFrom(approval, { answers: ['1'] }), /decision/);

  const color = { question: 'Which color?', options: [{ label: 'Red', description: 'warm' }, { label: 'Blue' }] };
  const sizes = { question: 'Which sizes?', multi: true, options: [{ label: 'S' }, { label: 'L' }] };
  const one = { kind: 'question', questions: [color] };
  const both = { kind: 'question', questions: [color, sizes] };
  assert.deepEqual(choicesOf(one).map((c) => c.reply), [{ answers: { 'Which color?': 'Red' } }, { answers: { 'Which color?': 'Blue' } }]);
  assert.deepEqual([choicesOf(both), choicesOf({ kind: 'question', questions: [sizes] })], [[], []], 'more than one tap');
  assert.match(describeAsk(both), /Question 1: Which color\?\n1\. Red - warm\n2\. Blue\nQuestion 2: Which sizes\? \(several/);
  const reply = replyFrom(both, { answers: ['2', ['1', 'XL']] });
  assert.deepEqual(reply, { answers: { 'Which color?': 'Blue', 'Which sizes?': ['S', 'XL'] } });
  assert.equal(replyText(both, reply), 'Blue, S, XL');
  assert.deepEqual(replyFrom({ kind: 'question', questions: [sizes] }, { answers: ['1', '2'] }).answers, { 'Which sizes?': ['S', 'L'] });
  for (const [answers, why] of [[['3', '1'], /no option 3/], [['1'], /missing for: Which sizes/], [[['1', '2'], '1'], /Only one/]]) assert.throws(() => replyFrom(both, { answers }), why);
});

test('limits of the accounts: in words, and which one is nearly used up', async () => {
  const soon = Date.now() + 3600e3;
  const machine = (id, kind, limits, more) => ({ id, kind, label: id, status: 'online', limits, setLimits(l) { this.limits = l; }, ...more });
  const here = machine('local', 'local', [{ agent: 'claude', limits: [{ id: 'five_hour', used: 97, resetsAt: soon }, { id: 'seven_day', used: 20, resetsAt: soon }] }, { agent: 'codex', limits: [{ id: '300m', used: 99, resetsAt: Date.now() - 1 }] }], {
    call: async (method) => (method === 'usage.stats' ? [{ day: '2026-03-01' }] : [{ agent: 'claude', limits: [{ id: 'seven_day_opus', used: 100, resetsAt: soon }] }]),
  });
  const away = machine('m1', 'ssh', [], { call: async () => Promise.reject(new Error('gone')) });
  const usage = new Usage({ fleet: Object.assign(new EventEmitter(), { list: () => [here, away, machine('r1', 'remote', [])] }) });
  assert.match(usage.summary(), /^Usage limits: Claude Code on local: [^;|]*97% used, resets \S+Z$/);
  assert.match(usage.summary({ all: true }), /97% used.*20% used/);
  assert.equal(usage.full('local', 'claude').id, 'five_hour');
  assert.equal(usage.full('local', 'codex'), null, 'it has reset meanwhile');
  assert.deepEqual(await usage.stats({}), [{ day: '2026-03-01', machineId: 'local', machine: 'local' }]);
  await usage.refresh();
  assert.equal(usage.full('local', 'claude'), null, 'one model only');
  assert.ok(limitName('300m', (t) => t) && limitName('10080m:x', (t) => t));
});
