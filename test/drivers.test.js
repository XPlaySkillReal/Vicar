// Codex, Antigravity and OpenCode, each against a stand-in that speaks its protocol.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { installFakes } from './fake-clis.js';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_HOST_DIR = path.join(dir, 'state');
process.env.VICAR_LOG_LEVEL = 'error';
process.env.HOME = dir;
process.env.PATH = `${installFakes(path.join(dir, 'bin'))}:${process.env.PATH}`;
const { Host } = await import('../host/src/host.js');
const { Store } = await import('../host/src/store.js');
const { UsageLog } = await import('../host/src/usage.js');
const { AGENTS } = await import('../host/src/agents/index.js');
const { strict, unwrap, windows } = await import('../host/src/agents/codex.js');
const { rules } = await import('../host/src/agents/opencode.js');

let n = 0;
async function start(agent, more = {}) {
  const root = path.join(dir, `w${++n}`);
  const cwd = path.join(root, 'shop');
  fs.mkdirSync(cwd, { recursive: true });
  process.env.FAKE_LOG = path.join(root, 'log');
  const file = process.env.FAKE_LOG;
  const make = () => new Host({ store: new Store(path.join(root, 'threads')), usage: new UsageLog(path.join(root, 'usage.jsonl')) });
  const w = { host: make(), cwd, log: () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
  w.told = (method) => w.log().filter((l) => l.method === method).map((l) => l.params);
  w.replies = () => w.log().filter((l) => l.reply).map((l) => l.reply);
  w.id = (await w.host.call('thread.create', { agent, cwd, title: 'T', ...more })).id;
  w.thread = () => w.host.threads.get(w.id);
  w.items = (type) => [...w.thread().items.values()].filter((i) => i.type === type && !i.hidden);
  /** Sends and waits for the end; `reply` answers what is asked. */
  w.run = async (text, reply) => {
    const before = w.items('turn').length;
    await w.host.call('thread.send', { thread: w.id, text });
    if (reply) {
      const ask = await until(() => w.thread().summary().asks[0]);
      w.asked = w.thread().items.get(ask.id);
      await w.host.call('thread.answer', { thread: w.id, ask: ask.id, reply });
    }
    await until(() => w.items('turn').length > before && !w.thread().turn);
    return w.items('turn').at(-1);
  };
  w.restart = () => (w.host.close(), (w.host = make()));
  return w;
}
const until = async (fn) => {
  for (let i = 0; i < 800; i++) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waited in vain');
};
const allow = { decision: 'allow' };

for (const agent of ['codex', 'agy', 'opencode']) {
  test(`${agent}: a command that needs your approval, tokens, and the same conversation after a restart`, async () => {
    const w = await start(agent, { mode: 'ask' });
    assert.equal((await w.run('command', allow)).state, 'done');
    assert.deepEqual([w.asked.kind, w.asked.what, w.asked.detail], ['approval', 'command', 'npm test']);
    const [tool] = w.items('tool');
    assert.deepEqual([tool.kind, tool.detail, tool.status, tool.output.trim()], ['command', 'npm test', 'done', 'ok']);
    assert.deepEqual(w.items('text').map((i) => [i.text, i.streaming]), [['Said: command', undefined]]);
    const [row] = await w.host.call('usage.stats', {});
    assert.deepEqual([row.agent, row.input + row.cacheRead, row.output], [agent, { codex: 100, agy: 150, opencode: 90 }[agent], 10]);
    await until(() => w.thread().summary().context);
    const { session } = w.thread().meta;
    w.restart();
    assert.equal((await w.run('again')).state, 'done');
    assert.equal(w.thread().meta.session, session);
    assert.equal(w.items('notice').length, 0);
    assert.equal(w.items('text').at(-1).text, 'Said: again');
    w.host.close();
  });

  test(`${agent}: an edit is shown as a diff, a question as a question, a plan as a plan`, async () => {
    const w = await start(agent, { mode: 'edits' });
    await w.run('edit', agent === 'codex' ? allow : null);
    const [edit, second] = w.items('tool');
    assert.deepEqual([edit.kind, edit.path, edit.add, edit.del], ['edit', '/p/a.js', 1, 1]);
    assert.match(edit.patch, /-old\n\+new$/);
    if (agent === 'codex') assert.deepEqual([second.path, second.patch, second.add], ['/p/b.js', '+one\n+two', 2]);
    await w.run('question', { answers: { 'Which color?': 'Red', ...(agent === 'agy' ? { 'Which sizes?': ['S', 'huge'] } : {}) } });
    assert.equal(w.asked.questions[0].options[0].label, 'Red');
    if (agent === 'codex') assert.deepEqual(w.replies().at(-1), { answers: { color: { answers: ['Red'] } } });
    if (agent === 'agy') assert.deepEqual(w.replies().at(-1), { action: 'accept', content: { q1: '1', q2: ['1'], q2_other: 'huge' } });
    if (agent === 'opencode') assert.deepEqual(w.told('POST /question/que_1/reply'), [{ answers: [['Red']] }]);
    await w.host.call('thread.update', { thread: w.id, plan: true });
    await w.run('plan');
    assert.deepEqual(w.items('plan').map((p) => p.text), ['# The plan\n1. Go']);
    w.host.close();
  });

  test(`${agent}: stopping, and a conversation it no longer has`, async () => {
    const w = await start(agent);
    await w.host.call('thread.send', { thread: w.id, text: 'hold' });
    await until(() => w.thread().meta.session && w.log().some((l) => JSON.stringify(l).includes('"hold"')));
    await new Promise((r) => setTimeout(r, 40));
    await w.host.call('thread.interrupt', { thread: w.id });
    await until(() => !w.thread().turn);
    assert.equal(w.items('turn').at(-1).state, 'interrupted');
    w.thread().meta.session = 'lost';
    w.host.store.flush?.();
    w.thread().driver.close();
    w.thread().driver = null;
    assert.equal((await w.run('hello')).state, 'done');
    assert.match(w.items('notice')[0].text, /no longer has this conversation/);
    w.host.close();
  });
}

test('codex: a refusal with words goes in as your remark, one without stops the turn', async () => {
  const w = await start('codex', { mode: 'ask' });
  await w.run('command', { decision: 'deny', message: 'use make' });
  assert.deepEqual(w.replies(), [{ decision: 'decline' }]);
  assert.match(w.told('turn/steer')[0].input[0].text, /said: use make/);
  assert.equal(w.asked.reason, 'Needs the network');
  assert.equal((await w.run('command', { decision: 'deny' })).state, 'interrupted');
  await w.run('command', { decision: 'always' });
  assert.deepEqual(w.replies().slice(1), [{ decision: 'cancel' }, { decision: 'acceptForSession' }]);
  w.host.close();
});

test('codex: every mode is a sandbox and a rule for asking; plan mode and effort go with the turn', async () => {
  const w = await start('codex');
  await w.run('one');
  const [begun] = w.told('thread/start');
  assert.deepEqual([begun.approvalPolicy, begun.approvalsReviewer, begun.sandbox], ['on-request', 'auto_review', 'workspace-write']);
  await w.host.call('thread.update', { thread: w.id, mode: 'full', plan: true, effort: 'high' });
  await w.run('two');
  const [one, two] = w.told('turn/start');
  assert.equal(one.sandboxPolicy, undefined);
  assert.deepEqual([two.sandboxPolicy.type, two.approvalPolicy, two.effort, two.collaborationMode.mode, two.collaborationMode.settings.model], ['dangerFullAccess', 'never', 'high', 'plan', 'gpt-a']);
  const [a] = await w.host.call('usage.stats', {});
  assert.deepEqual([a.input, a.cacheRead, a.output], [80, 120, 20], 'the totals are counted once');
  w.host.close();
});

test('codex: subagents, todos, compacting and a used up limit', async () => {
  const w = await start('codex');
  await w.run('subagent');
  const [sub] = w.items('subagent');
  assert.deepEqual([sub.title, sub.status, sub.result, sub.model], ['Look around', 'done', 'Nothing here', 'gpt-b']);
  assert.deepEqual(w.items('text').map((i) => Boolean(i.parent)), [true, false]);
  await w.run('todos');
  assert.deepEqual(w.items('todos')[0].list.map((t) => t.status), ['done', 'running']);
  await w.host.call('thread.compact', { thread: w.id });
  await until(() => w.items('compaction').length && !w.thread().turn);
  await w.host.call('thread.send', { thread: w.id, text: 'limit' });
  await until(() => w.thread().meta.limitedUntil === 1900500000_000);
  w.host.close();
});

test('codex: models with the default first, limits, and one answer as JSON', async () => {
  process.env.FAKE_LOG = path.join(dir, 'think');
  assert.deepEqual((await AGENTS.codex.models()).map((m) => [m.id, m.label, m.efforts]), [['', 'A', ['high']], ['gpt-b', 'B', ['low']]]);
  const { limits, ...account } = await AGENTS.codex.limits();
  assert.deepEqual(limits.map((l) => [l.id, l.used]), [['300m', 40], ['10080m', 100]]);
  assert.deepEqual(account, { plan: 'plus', account: { email: 'me@example.com', org: null }, credits: 2 });
  assert.deepEqual(windows({ limitId: 'one-model', primary: { usedPercent: 1 } }), []);
  assert.deepEqual(windows({ planType: 'free', primary: { usedPercent: 1 }, individualLimit: { limit: '10', remainingPercent: 75, resetsAt: 5 } }), [{ id: '43200m', used: 1, resetsAt: 0 }, { id: 'monthly_credits', used: 25, resetsAt: 5000 }]);
  assert.equal(await AGENTS.codex.signedIn(), true);
  const schema = { type: 'object', properties: { title: { type: 'string', maxLength: 9 }, note: { type: 'string' } }, required: ['title'] };
  const r = await AGENTS.codex.think({ system: 'S', input: 'I', schema });
  assert.deepEqual(JSON.parse(r.stdout).structured_output, { title: 'Short' });
  assert.deepEqual(strict(schema).required, ['title', 'note']);
  assert.equal(unwrap(`/bin/bash -lc "echo \\"a\\""`), 'echo "a"');
  assert.equal(unwrap('ls -la'), 'ls -la');
});

test('antigravity: its mode, model and effort follow the thread; full access is a start of its own', async () => {
  const w = await start('agy', { mode: 'edits', model: 'gemini-b', effort: 'low' });
  await w.run('one');
  assert.deepEqual(w.told('session/set_mode').map((p) => p.modeId), ['accept-edits']);
  assert.deepEqual(w.told('session/set_config_option').map((p) => [p.configId, p.value]), [['model', 'gemini-b'], ['thought_level', 'low']]);
  await w.host.call('thread.update', { thread: w.id, mode: 'full' });
  await w.run('two');
  const starts = w.log().filter((l) => l.args).map((l) => l.args);
  assert.deepEqual(starts, [['acp', '--cli_dir_name', 'vicar'], ['acp', '--cli_dir_name', 'vicar', '--dangerously-skip-permissions']]);
  assert.equal(w.told('session/resume')[0].sessionId, 'aaaaaaaa-1');
  w.host.close();
});

test('antigravity: a model once with all its efforts, and limits per group', async () => {
  assert.deepEqual((await AGENTS.agy.models()).map((m) => [m.id, m.label, m.efforts.length]), [['', 'Default', 4], ['gemini-a', 'Gemini A', 2], ['gemini-b', 'Gemini B', 1]]);
  assert.deepEqual((await AGENTS.agy.limits()).limits.map((l) => [l.id, l.used]), [['10080m', 25], ['300m:Other', 0]]);
});

test('antigravity: a used up quota is no answer, and the turn it ended is not done', async () => {
  const w = await start('agy');
  const ends = [];
  w.thread().on('ended', (e) => ends.push([e.state, e.code]));
  for (const text of ['quota', 'quota in the middle']) {
    w.thread().meta.limitedUntil = null;
    assert.equal((await w.run(text)).state, 'error');
    assert.match(w.thread().meta.error, /^Individual quota reached/);
    assert.ok(Math.abs(w.thread().meta.limitedUntil - Date.now() - (86 * 3600 + 9 * 60 + 25) * 1000) < 5000, 'until when it says');
  }
  assert.deepEqual(ends, [['error', 'limit'], ['error', 'limit']]);
  assert.deepEqual(w.items('text').map((i) => i.text), ['I will write the file now.'], 'its error is not taken for its words');
  // It got past it by itself: a remark, not the end.
  w.thread().meta.limitedUntil = null;
  assert.equal((await w.run('quota passes')).state, 'done');
  assert.equal(w.items('notice').at(-1).level, 'warn');
  assert.match(w.items('text').at(-1).text, /^Said: quota passes/);
  // In pieces it is the same error, and what only begins like one is not lost.
  const texts = w.items('text').length;
  assert.equal((await w.run('pieces')).state, 'error');
  assert.deepEqual([ends.at(-1), w.items('text').length], [['error', 'limit'], texts]);
  w.thread().meta.limitedUntil = null;
  assert.equal((await w.run('warns')).state, 'done');
  assert.equal(w.items('text').at(-1).text, '⚠ Individual quota reached. Resets in 1h0m0s.');
  w.host.close();
});

test('antigravity: Vicar’s own agent gets no commands', async () => {
  const { AntigravityDriver } = await import('../host/src/agents/antigravity.js');
  const d = new AntigravityDriver({ meta: { mode: 'ask' } }, { mcp: { vicar: {} } });
  const options = [{ optionId: 'y', kind: 'allow_once' }, { optionId: 'n', kind: 'reject_once' }];
  const ask = (toolCall) => d.onRequest('session/request_permission', { toolCall: { toolCallId: 'c', ...toolCall }, options });
  assert.equal((await ask({ name: 'run_command', kind: 'execute' })).outcome.optionId, 'n');
  assert.equal((await ask({ name: 'mcp_vicar_list', kind: 'other' })).outcome.optionId, 'y');
});

test('opencode: a subagent gets the rules of its thread; what it did is below it', async () => {
  const w = await start('opencode', { mode: 'ask', model: 'free/m1', effort: 'high' });
  await w.run('subagent');
  const [sub] = w.items('subagent');
  assert.deepEqual([w.items('subagent').length, sub.title, sub.kind, sub.status, sub.result], [1, 'Look around', 'explore', 'done', 'Nothing here']);
  assert.deepEqual(w.items('text').map((i) => Boolean(i.parent)), [true, false]);
  const [{ permission }] = await until(() => w.told('PATCH /session/ses_2').length) && w.told('PATCH /session/ses_2');
  assert.deepEqual(permission.at(-1), { permission: 'task', pattern: '*', action: 'deny' }, 'what it may not do stays');
  assert.deepEqual(permission.slice(0, -1), rules({ mode: 'ask' }));
  const [p] = w.told('POST /session/ses_1/prompt_async');
  assert.deepEqual([p.model, p.variant, p.agent], [{ providerID: 'free', modelID: 'm1' }, 'high', 'build']);
  assert.ok(w.log()[0].password, 'nobody else on this machine can use its server');
  w.host.close();
});

test('opencode: the last matching rule counts', () => {
  const may = (mode, permission, pattern = 'x') => rules({ mode }).findLast((r) => [permission, '*'].includes(r.permission) && (r.pattern === '*' || pattern.endsWith(r.pattern.slice(1)))).action;
  assert.deepEqual(['bash', 'edit', 'read', 'webfetch', 'external_directory', 'my_tool'].map((p) => may('ask', p)), ['ask', 'ask', 'allow', 'ask', 'ask', 'ask']);
  assert.deepEqual([may('edits', 'edit'), may('edits', 'bash'), may('full', 'bash'), may('ask', 'read', 'a.env')], ['allow', 'ask', 'allow', 'ask']);
  const own = rules({ own: true }).findLast((r) => ['bash', '*'].includes(r.permission));
  assert.equal(own.action, 'deny');
});

test('opencode: errors, a used up quota, and a model list without old ones', async () => {
  const w = await start('opencode', { mode: 'auto' });
  assert.equal(w.thread().meta.mode, 'ask', 'it has no "auto", so it asks');
  assert.equal((await w.run('broken')).state, 'error');
  assert.equal(w.items('notice').at(-1).text, 'No such model');
  await w.run('quota');
  assert.match(w.items('notice').at(-1).text, /Free usage exceeded\. Trying again\./);
  await w.run('command', { decision: 'deny', message: 'use make' });
  assert.deepEqual(w.told('POST /permission/per_1/reply'), [{ reply: 'reject', message: 'use make' }]);
  assert.deepEqual((await AGENTS.opencode.models()).map((m) => [m.id, m.efforts]), [['', []], ['free/m1', ['low', 'high']]]);
  w.host.close();
});

test('a saved Claude conversation: your words, its steps and answers, none of what Claude Code wrote itself', async () => {
  const { replay } = await import('../host/src/agents/claude.js');
  const at = (s) => new Date(Date.UTC(2026, 2, 1, 8, 0, s)).toISOString();
  const user = (content, s) => ({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, timestamp: at(s) });
  const claude = (s, ...content) => ({ type: 'assistant', message: { role: 'assistant', content }, parent_tool_use_id: null, timestamp: at(s) });
  const result = (id, content, s, more = {}) => user([{ type: 'tool_result', tool_use_id: id, content, ...more }], s);
  const items = replay([
    user([{ type: 'text', text: '<pasted_content id="1">\nFix the test\n</pasted_content><system-reminder>be nice</system-reminder>' }], 0),
    claude(1, { type: 'thinking', thinking: 'hm' }, { type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'npm test' } }),
    result('a', '1 failed', 3, { is_error: true }),
    claude(4, { type: 'tool_use', id: 'b', name: 'Agent', input: { description: 'Look', prompt: 'Look around' } }),
    result('b', 'Found it', 5),
    user('<task-notification>x</task-notification>', 6),
    user('Another Claude session sent a message:\n<cross-session-message from="x">hi</cross-session-message>', 7),
    claude(8, { type: 'text', text: 'Done.' }),
    user('<command-name>/plan</command-name><command-args>the search</command-args>', 10),
    claude(11, { type: 'tool_use', id: 'c', name: 'ExitPlanMode', input: { plan: '# Search' } }, { type: 'tool_use', id: 'd', name: 'Read', input: { file_path: '/srv/a.js' } }),
    user('[Request interrupted by user]', 12),
  ]);
  assert.deepEqual(items.map((i) => [i.type, i.text ?? i.status ?? i.state]), [
    ['user', 'Fix the test'], ['thinking', 'hm'], ['tool', 'error'], ['subagent', 'done'], ['text', 'Done.'], ['turn', 'done'],
    ['user', '/plan the search'], ['tool', 'stopped'], ['plan', '# Search'], ['turn', 'interrupted'],
  ]);
  assert.equal(items[2].output, '1 failed');
  assert.deepEqual([items[5].ms, items[0].at], [10_000, Date.parse(at(0))]);
  assert.ok(items.every((i) => i.turn));
});

test('a saved Codex conversation', async () => {
  const { replay } = await import('../host/src/agents/codex.js');
  const items = replay({ id: 'x', turns: [
    { id: 't1', status: 'completed', startedAt: 100, completedAt: 160, items: [
      { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'Fix it' }, { type: 'localImage', path: '/x.png' }] },
      { type: 'reasoning', id: 'r', summary: ['hm'] },
      { type: 'commandExecution', id: 'c', command: "/bin/bash -lc 'npm test'", status: 'completed', aggregatedOutput: 'ok' },
      { type: 'agentMessage', id: 'm', text: 'Fixed.' },
    ] },
    { id: 't2', status: 'interrupted', startedAt: 200, items: [{ type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'More' }] }] },
  ] });
  assert.deepEqual(items.map((i) => [i.type, i.text ?? i.title ?? i.state]), [['user', 'Fix it\n[image]'], ['thinking', 'hm'], ['tool', 'npm test'], ['text', 'Fixed.'], ['turn', 'done'], ['user', 'More'], ['turn', 'interrupted']]);
  assert.equal(items[4].ms, 60_000);
});

test('Claude: what a subagent in the background found, not the notice that it was handed over', async () => {
  const { ClaudeDriver } = await import('../host/src/agents/claude.js');
  const { Recording } = await import('../host/src/past.js');
  const rec = new Recording();
  const d = new ClaudeDriver(rec, {});
  const by = (id, name, input, parent = null) => d.on({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id, name, input }] } });
  const task = (subtype, more) => d.on({ type: 'system', subtype, task_id: 't1', tool_use_id: 'a', ...more });
  by('a', 'Agent', { description: 'Look', prompt: 'Look', run_in_background: true });
  task('task_started', { description: 'Look', is_backgrounded: true });
  by('h', 'SubagentHandback', { report: 'The word is x.' }, 'a');
  task('task_notification', { status: 'completed', summary: "This agent's report was delivered to you as a message from x." });
  const item = rec.items.get('a');
  assert.deepEqual([item.status, item.result, rec.items.has('h')], ['done', 'The word is x.', false]);
});

test('claude: its limits, also of a single model, not started ones and money', async () => {
  const { limitsFrom } = await import('../host/src/agents/claude.js');
  const at = '2030-01-01T00:00:00Z';
  const week = { utilization: 5, resets_at: at };
  assert.deepEqual(
    limitsFrom({ five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 41, utilization_precise: 41.3, resets_at: at }, seven_day_opus: null, seven_day_other: week, model_scoped: [{ display_name: 'Fable', ...week }, { display_name: 'X', utilization: null, resets_at: null }], extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 10, utilization: null } }),
    [{ id: 'five_hour', used: 0, resetsAt: 0 }, { id: 'seven_day', used: 41.3, resetsAt: Date.parse(at) }, { id: 'seven_day_fable', label: 'Fable', used: 5, resetsAt: Date.parse(at) }, { id: 'monthly_spend', used: 20, resetsAt: 0 }],
  );
  assert.deepEqual(limitsFrom({}), []);
});

test('limits are asked for once at a time, and a failure keeps the last reading', async () => {
  const { Agents } = await import('../host/src/agents/index.js');
  let asked = 0;
  let fail = false;
  const agents = new Agents({ x: { id: 'x', limits: async () => (asked++, await new Promise((r) => setTimeout(r, 5)), fail ? Promise.reject(new Error('no answer')) : { limits: [{ id: 'five_hour', used: 1, resetsAt: 0 }] }) } });
  agents.list = async () => [{ id: 'x', installed: true, signedIn: true }];
  await Promise.all([agents.limits(), agents.limits()]);
  agents.heard({ agent: 'x', limits: [{ id: 'five_hour', used: 2, resetsAt: 0 }] });
  await agents.limits();
  assert.equal(asked, 1);
  fail = true;
  agents.limitInfo.get('x').asked = 0;
  const [known] = await agents.limits({ refresh: true });
  assert.deepEqual([asked, known.error, known.limits[0].used, 'asked' in known], [2, 'no answer', 2, false]);
});

test('claude, agy: what runs on in the background is known after the turn', async () => {
  const { ClaudeDriver } = await import('../host/src/agents/claude.js');
  const { AntigravityDriver } = await import('../host/src/agents/antigravity.js');
  const w = await start('codex');
  const t = w.thread();
  const system = (subtype, more) => t.driver.on({ type: 'system', subtype, ...more });
  const call = (id, name, input, result) => {
    t.driver.on({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
    return () => t.driver.on({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, tool_use_result: result });
  };
  const live = (...tasks) => system('background_tasks_changed', { tasks });

  t.driver = new ClaudeDriver(t, {});
  // In the order Claude Code 2.1 sends it.
  let result = call('fg', 'Bash', { command: 'make' });
  system('task_started', { task_id: 'k0', tool_use_id: 'fg', is_backgrounded: false, task_type: 'local_bash' });
  system('task_notification', { task_id: 'k0', status: 'completed' });
  result();
  await t.turnEnded();
  assert.equal(t.summary().background, false, 'one in the foreground is over');

  result = call('bg', 'Bash', { command: 'make all', run_in_background: true }, { backgroundTaskId: 'k1' });
  live({ task_id: 'k1', task_type: 'local_bash' });
  system('task_started', { task_id: 'k1', tool_use_id: 'bg', is_backgrounded: true, task_type: 'local_bash' });
  result();
  await t.turnEnded();
  assert.deepEqual([t.items.get('bg').status, t.summary().background], ['running', true]);
  live(); // even if only the item says so, as with a version that sends no list
  assert.equal(t.summary().background, true);
  system('task_notification', { task_id: 'k1', status: 'completed' });
  t.turnStarted();
  await t.turnEnded();
  assert.deepEqual([t.items.get('bg').status, t.summary().background], ['done', false]);

  // A monitor's call is over at once; a watcher Claude starts for itself does not count.
  live({ task_id: 'k2', task_type: 'monitor' }, { task_id: 'k3', ambient: true });
  assert.equal(t.summary().background, true);
  live({ task_id: 'k3', ambient: true });
  assert.equal(t.summary().background, false);
  t.closeDriver();

  t.driver = new AntigravityDriver(t, {});
  const command = (toolCallId, more) => t.driver.onTool({ toolCallId, name: 'run_command', kind: 'execute', status: 'completed', rawInput: { CommandLine: 'make', ...more } });
  command('one', {});
  assert.equal(t.summary().background, false);
  command('two', { IsDaemon: true });
  assert.equal(t.summary().background, true);
  t.driver = null;
  w.host.close();
});

test('a single call outside of any thread is noted with what it used, for the project it was about', async () => {
  const { Agents } = await import('../host/src/agents/index.js');
  const out = [{ type: 'system' }, { type: 'result', structured_output: {}, modelUsage: { haiku: { canonicalModel: 'claude-haiku', inputTokens: 5, outputTokens: 6, cacheReadInputTokens: 7, cacheCreationInputTokens: 8, costUSD: 0.01 } } }];
  const asked = [];
  let stdout = JSON.stringify(out);
  const agents = new Agents({ claude: { id: 'claude', think: async (job) => (asked.push(job), { code: 0, stdout, stderr: '' }) } });
  agents.list = async () => [{ id: 'claude', installed: true, signedIn: true }];
  const notes = [];
  agents.used = (r) => notes.push(r);
  await agents.think({ system: 'S', input: 'I', model: 'haiku', cwd: '/srv/shop', purpose: 'look' });
  assert.deepEqual(asked, [{ system: 'S', input: 'I', model: 'haiku' }]);
  const [{ at, ...r }] = notes;
  assert.deepEqual(r, { agent: 'claude', cwd: '/srv/shop', purpose: 'look', model: 'claude-haiku', input: 5, output: 6, cacheRead: 7, cacheWrite: 8, cost: 0.01 });
  stdout = 'Not logged in';
  assert.equal((await agents.think({ system: 'S', input: 'I' })).stdout, stdout);
  assert.equal(notes.length, 1);
});
