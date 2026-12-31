// What the page works out without a DOM: the blocks of a conversation, the sums
// of the usage page. And an agent's question in words, for voice and phones.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tempDir } from './helpers.js';

process.env.VICAR_DATA_DIR = tempDir();
const { latestTodos, layout } = await import('../web/js/blocks.js');
const { niceMax, perDay, sumBy } = await import('../web/js/usage-sums.js');
const { limitName, poolsOf, resetsIn, windowsOf } = await import('../web/js/limits.js');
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

test('what an approval is about, in plain words: arguments instead of JSON, and nothing left out', async () => {
  const { askBrief, askLine, askText, askWords } = await import('../web/js/ask-words.js');
  const ask = { kind: 'approval', what: 'mcp', title: 'notes: brain_ask', detail: JSON.stringify({ question: 'Which port?', use_model: false, limit: 5, in: { a: 1 } }, null, 2) };
  const words = askWords(ask);
  assert.deepEqual([words.does, words.main, words.rest], ['Use “brain ask” from notes', 'Which port?', '']);
  assert.deepEqual(words.facts, [['use model', 'no'], ['limit', '5'], ['in', '{"a":1}']]);
  assert.equal(askText(ask), 'Use “brain ask” from notes');
  assert.equal(askBrief(ask), 'Which port?');
  assert.equal(askBrief({ ...ask, detail: '{"limit":5,"all":true,"x":1}' }), 'limit: 5\nall: yes', 'no argument says what it is about: the first ones');
  // Once it is over: the conversation and the orchestrator still know what it was about.
  const { askNote } = await import('../src/fleet/asks.js');
  const { itemText } = await import('../src/orchestrator/tools.js');
  const note = askNote({ id: 'local/t', agent: 'claude', name: 'shop' }, { ...ask, id: 'q1' });
  assert.deepEqual([note.about, askLine(note), askLine(ask)], ['Which port?', 'Use “brain ask” from notes: Which port?', 'Use “brain ask” from notes: Which port?']);
  assert.equal(itemText({ ...ask, type: 'ask', state: 'answered', reply: { decision: 'deny', message: 'later' } }), '[asked the user] Use “brain ask” from notes: Which port? -> Deny: later');
  assert.equal(itemText({ type: 'ask', kind: 'approval', what: 'command', title: 'Delete the build', detail: 'rm -rf build', state: 'withdrawn' }), '[asked the user] Delete the build: rm -rf build -> withdrawn');
  for (const what of [undefined, 'tool']) assert.equal(askWords({ what, title: 'src/a.js' }).main, 'src/a.js', 'a path is no tool');
  assert.equal(askWords({ what: 'tool', title: 'Glob' }).does, 'Use “Glob”');
  const wordy = askWords({ what: 'command', title: 'Delete the build' });
  assert.deepEqual([wordy.main, wordy.code], ['Delete the build', false], 'words of the agent are not shown as a command');
  const long = askWords({ ...ask, detail: JSON.stringify({ text: 'x'.repeat(500) }) });
  assert.deepEqual([long.main.length, long.facts[0][1].length], [281, 500], 'cut in the card, whole in the details');
  const broken = askWords({ ...ask, detail: '{ "question": "cut o' });
  assert.deepEqual([broken.main, broken.rest], ['', '{ "question": "cut o']);
  const command = { what: 'command', title: 'Delete the build', detail: 'rm -rf build' };
  assert.deepEqual([askWords(command).main, askWords(command).why, askText(command)], ['rm -rf build', 'Delete the build', 'Delete the build']);
  assert.deepEqual([askWords({ what: 'edit', title: 'src/a.js', path: '/srv/shop/src/a.js' }).facts, askText({ what: 'edit', title: 'src/a.js', path: '/srv/shop/src/a.js' })], [[], 'Change a file: src/a.js']);
  assert.equal(askWords({ what: 'web', title: 'https://example.com', detail: 'Read the prices' }).rest, 'Read the prices');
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

test('limits: how much is used over all accounts, the pace and the next refill', () => {
  const now = Date.parse('2026-03-01T12:00:00Z');
  const h = 3600e3;
  const account = (machine, email, plan, limits, at = now) => ({ machineId: machine, machine, agent: 'claude', plan, at, account: email ? { email } : null, limits });
  const five = (used, inHours) => ({ id: 'five_hour', used, resetsAt: now + inHours * h });
  const week = (used, inHours) => ({ id: 'seven_day', used, resetsAt: now + inHours * h });

  // One account on two machines is one, with the newer reading.
  const [one] = poolsOf([account('a', 'Me@example.com', 'max', [week(10, 84), five(80, 2.5)]), account('b', 'me@example.com', 'max', [five(90, 2.5)], now - h)], now);
  assert.deepEqual(one.accounts.map((a) => a.machines), [['a', 'b']]);
  assert.deepEqual(one.windows.map((w) => [w.kind, w.used, w.pace, w.columns.length]), [['session', 80, 'ahead', 1], ['weekly', 10, 'under', 1]]);

  // Two accounts: sessions count by the size of the plan (1 and 5), the soonest reset is first.
  const [two] = poolsOf([account('a', '', 'max', [five(0, 4)]), account('b', '', 'pro', [five(60, 1)])], now);
  const [session] = two.windows;
  assert.deepEqual([session.used, session.next, session.columns.map((c) => c.account.machine)], [10, { at: now + h, percent: 10 }, ['b', 'a']]);

  // The week is used up: the session is of no use until that resets.
  const [spent] = poolsOf([account('a', '', 'pro', [five(10, 2), week(100, 30)])], now);
  assert.deepEqual([spent.windows[0].used, spent.windows[0].columns[0].window.resetsAt], [100, now + 30 * h]);

  // Not started yet, a model's own limit, money, and names nobody knows.
  const read = windowsOf({ limits: [{ id: 'monthly_spend', used: 3 }, { id: 'seven_day_fable', label: 'Fable', used: 5, resetsAt: 0 }, { id: '300m:Claude and GPT', used: 0 }, { id: '43200m', used: 1 }, { id: 'odd_one', used: 120 }] });
  assert.deepEqual(read.map((w) => [w.kind, w.label, w.used, resetsIn(w, now)]), [['weekly', 'Fable', 5, null], ['monthly', 'Monthly spend', 3, null], ['monthly', 'Monthly', 1, null], ['other', 'odd one', 100, null], ['session', 'Claude and GPT session', 0, null]]);
  assert.deepEqual([26 * h, 125 * 60e3, 90e3, 30e3, 0].map((ms) => resetsIn({ resetsAt: now + ms }, now)), ['resets in 1d 2h', 'resets in 2h 5m', 'resets in 1m', 'resets in a moment', 'resets now']);
  assert.deepEqual(poolsOf([account('a', '', null, [])], now), []);
});
