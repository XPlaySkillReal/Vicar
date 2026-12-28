// "/" commands: what each agent offers, how it gets there, and those Vicar carries out itself.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { installFakes } from './fake-clis.js';
import { fakeAgents } from './fake-agent.js';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_HOST_DIR = path.join(dir, 'state');
process.env.VICAR_LOG_LEVEL = 'error';
process.env.HOME = dir;
process.env.PATH = `${installFakes(path.join(dir, 'bin'))}:${process.env.PATH}`;
const { Host } = await import('../host/src/host.js');
const { Store } = await import('../host/src/store.js');
const { UsageLog } = await import('../host/src/usage.js');
const { Agents } = await import('../host/src/agents/index.js');
const { clean, commandIn, findModel, withOwn } = await import('../host/src/commands.js');
const { commandAt, rankCommands, bareCommand } = await import('../web/js/commands.js');

const until = async (fn) => {
  for (let i = 0; i < 500; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waited in vain for ${fn}`);
};
let n = 0;
async function start(agent, { agents, ...more } = {}) {
  const root = path.join(dir, `w${++n}`);
  const cwd = path.join(root, 'shop');
  fs.mkdirSync(cwd, { recursive: true });
  const file = (process.env.FAKE_LOG = path.join(root, 'log'));
  const host = new Host({ store: new Store(path.join(root, 'threads')), usage: new UsageLog(path.join(root, 'usage.jsonl')), ...(agents ? { agents } : {}) });
  const { id } = await host.call('thread.create', { agent, cwd, title: 'T', ...more });
  const t = host.threads.get(id);
  const items = (type) => [...t.items.values()].filter((i) => i.type === type && !i.hidden);
  return {
    host, id, cwd, t, items,
    told: (method) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.method === method).map((l) => l.params),
    list: async () => (await host.call('commands.list', { thread: id })).map((c) => c.name),
    run: async (text) => {
      const before = items('turn').length;
      await host.call('thread.send', { thread: id, text });
      await until(() => items('turn').length > before && !t.turn);
      return items('turn').at(-1).state;
    },
  };
}

test('what counts as a command, and lists in one shape', () => {
  assert.deepEqual(commandIn(' /review the\nlogin '), { name: 'review', args: 'the\nlogin' });
  for (const text of ['see /review', '/ x', '', 'x']) assert.equal(commandIn(text), null, text);
  assert.deepEqual(clean([{ name: 'a', note: ' one\n two ', aliases: ['b', 3] }, { name: 'a' }, { name: 'has space' }, { name: '/x' }, null, { name: 'git/hello', hint: '' }]), [{ name: 'a', note: 'one two', hint: undefined, aliases: ['b'] }, { name: 'git/hello', note: undefined, hint: undefined }]);
  assert.deepEqual(clean('no list'), []);
  // The agent's own come before Vicar's, also by another name; before there is a thread there is nothing to clear.
  assert.deepEqual(withOwn([{ name: 'fresh', aliases: ['clear'] }, { name: 'plan' }]).map((c) => c.name), ['model', 'effort', 'rename', 'fresh', 'plan']);
  assert.deepEqual(withOwn([], { live: false }).map((c) => c.name), ['model', 'effort', 'plan']);
  const models = [{ id: '', label: 'Default' }, { id: 'opus', label: 'Opus 5' }, { id: 'opus-x', label: 'Opus X' }, { id: 'haiku', label: 'Haiku' }];
  assert.deepEqual(['Opus', 'hai', 'opus x', 'default', 'pus', 'z'].map((q) => findModel(models, q)?.id), ['opus', 'haiku', 'opus-x', '', undefined, undefined]);
});

test('the message box: where a command is written, and the best match first', () => {
  assert.deepEqual(commandAt('/git/he', 7), { sign: '/', from: 0, query: 'git/he' });
  assert.deepEqual(commandAt('use $ti', 7), { sign: '$', from: 4, query: 'ti' });
  for (const text of ['/a b', 'x /a', 'costs 5$', 'a$b']) assert.equal(commandAt(text, text.length), null, text);
  const list = [{ name: 'recap' }, { name: 'autocompact' }, { name: 'pre-compact' }, { name: 'compact-more' }, { name: 'compact' }, { name: 'clear', aliases: ['new'] }, { name: 'x', note: 'Compacts it' }];
  assert.deepEqual(rankCommands(list, 'compact').map((c) => c.name), ['compact', 'compact-more', 'pre-compact', 'autocompact', 'x']);
  assert.deepEqual(rankCommands(list, 'NEW').map((c) => c.name), ['clear']);
  assert.equal(rankCommands(list, '').length, list.length);
  assert.deepEqual([bareCommand('/model '), bareCommand('/model x'), bareCommand('model')], ['model', null, null]);
});

test('Vicar’s own: model, effort, plan, title and a new start, without the agent', async () => {
  const { agents, drivers } = fakeAgents();
  const w = await start('fake', { agents });
  assert.equal(await w.run('hello'), 'done');
  assert.equal(await w.run('/model fake 1'), 'done');
  assert.equal(await w.run('/effort high'), 'done');
  assert.equal(await w.run('/rename The shop'), 'done');
  assert.deepEqual([w.t.meta.model, w.t.meta.effort, w.t.meta.title], ['fake-1', 'high', 'The shop']);
  assert.equal(await w.run('/effort huge'), 'error');
  assert.match(w.t.meta.error, /Possible: default, low, high/);
  assert.equal(await w.run('/model gpt'), 'error');
  assert.equal(await w.run('/plan the search'), 'done');
  assert.equal(w.t.meta.plan, true);
  assert.deepEqual(drivers.flatMap((d) => d.got), ['hello', 'the search']);
  assert.equal(w.items('user').at(-1).text, '/plan the search', 'you see what you wrote');

  assert.ok(w.t.meta.session && w.t.meta.context);
  assert.equal(await w.run('/new'), 'done');
  assert.deepEqual([w.t.meta.session, w.t.meta.context, w.t.driver], [null, null, null]);
  assert.equal(w.items('compaction').at(-1).cleared, true);
  assert.equal(await w.run('/unknown thing'), 'done');
  assert.deepEqual(drivers.at(-1).got, ['/unknown thing'], 'what nobody knows is the agent’s to answer');
  w.host.close();
});

test('an agent’s command of the same name is its own; one for a busy agent waits for the end of the turn', async () => {
  const { agents, drivers } = fakeAgents();
  agents.offers = [{ name: 'rename', note: 'Rename a symbol' }, { name: 'tidy' }];
  const w = await start('fake', { agents });
  await w.run('/rename a b');
  assert.equal(w.t.meta.title, 'T');
  assert.deepEqual(drivers[0].got, ['/rename a b']);
  await w.host.call('thread.send', { thread: w.id, text: 'hold' });
  await until(() => drivers[0].finish);
  assert.deepEqual(await w.host.call('thread.send', { thread: w.id, text: 'and /tidy', steer: true }), { steered: true });
  const { queued } = await w.host.call('thread.send', { thread: w.id, text: '/tidy up', steer: true });
  assert.ok(queued);
  await assert.rejects(w.host.call('thread.sendQueued', { thread: w.id, id: queued }), /between two turns/);
  assert.equal(w.t.meta.queue.length, 1, 'it still waits');
  drivers[0].finish();
  await until(() => drivers[0].got.includes('/tidy up'));
  assert.deepEqual(drivers[0].steered, ['and /tidy']);
  w.host.close();
});

test('the agent of the orchestrator gets its messages as they are', async () => {
  const { agents, drivers } = fakeAgents();
  const w = await start('fake', { agents, toolkit: 'orchestrator' });
  await w.run('/clear');
  assert.deepEqual([drivers[0].got, await w.list()], [['/clear'], []]);
  w.host.close();
});

test('codex: compact, review, a goal and skills go through its interface', async () => {
  const w = await start('codex');
  assert.deepEqual(await w.list(), ['clear', 'model', 'effort', 'plan', 'rename', 'compact', 'review', 'goal', 'init', 'tidy'], 'known before it runs');
  assert.equal(await w.run('/compact'), 'done');
  assert.equal(w.items('compaction')[0].auto, false);
  assert.equal(await w.run('/review'), 'done');
  assert.equal(await w.run('/review only the login'), 'done');
  assert.deepEqual(w.told('review/start').map((p) => p.target), [{ type: 'uncommittedChanges' }, { type: 'custom', instructions: 'only the login' }]);
  assert.equal(w.items('text').at(-1).text, 'Looks good');
  assert.equal(w.told('turn/start').length, 0);

  await w.run('/tidy the code');
  await w.run('please use $tidy, not $off or $HOME');
  const skill = { type: 'skill', name: 'tidy', path: '/s/tidy/SKILL.md' };
  assert.deepEqual(w.told('turn/start').map((p) => [p.input[0].text, p.input.slice(1)]), [['$tidy the code', [skill]], ['please use $tidy, not $off or $HOME', [skill]]]);
  await w.run('/init');
  assert.match(w.told('turn/start').at(-1).input[0].text, /AGENTS\.md/);

  await w.run('/goal');
  assert.match(w.items('notice').at(-1).text, /no goal/);
  assert.equal(await w.run('/goal all tests pass'), 'done');
  assert.equal(w.items('text').at(-1).text, 'Reached');
  await w.host.call('thread.send', { thread: w.id, text: '/goal hold' });
  await until(() => w.t.driver.goal === 'active' && w.t.driver.turns.get(w.t.driver.id) === 'g1');
  await w.host.call('thread.interrupt', { thread: w.id });
  await until(() => !w.t.turn);
  assert.equal(w.told('thread/goal/set').at(-1).status, 'paused', 'stopped means stopped');
  w.host.close();
});

test('opencode: a command as the first message, compacting, and a list without a thread', async () => {
  const w = await start('opencode', { model: 'free/m1' });
  assert.deepEqual((await w.host.call('commands.list', { agent: 'opencode', cwd: w.cwd })).slice(3), [
    { name: 'compact', note: 'Free up context by summarizing the conversation so far', hint: undefined, aliases: ['summarize'] },
    { name: 'review', note: 'review changes', hint: '[arguments]' },
    { name: 'git/hello', note: undefined, hint: undefined, skill: true },
  ]);
  await w.run('/review main');
  assert.deepEqual(w.told('POST /session/ses_1/command').map((p) => [p.command, p.arguments]), [['review', 'main']]);
  await w.run('/git/hello');
  assert.equal(w.items('text').at(-1).text, 'Said: git/hello()');
  await w.run('/compact');
  assert.deepEqual(w.told('POST /session/ses_1/summarize'), [{ providerID: 'free', modelID: 'm1' }]);
  assert.equal(w.items('compaction').length, 1);
  assert.equal(w.told('POST /session/ses_1/prompt_async').length, 0);
  const { driver } = w.t;
  await w.run('/clear');
  assert.deepEqual([w.told('POST /session').length, w.t.driver === driver, w.items('compaction').at(-1).cleared], [2, true, true]);
  w.host.close();
});

test('antigravity: what it told in a thread is remembered for the folder', async () => {
  const w = await start('agy');
  assert.ok((await w.list()).includes('grill-me'));
  await w.run('/plan it');
  assert.equal(w.told('session/prompt')[0].prompt[0].text, '/plan it', 'it has one of its own');
  await until(() => w.t.commands.length);
  assert.deepEqual(await w.list(), ['clear', 'model', 'effort', 'rename', 'goal', 'plan']);
  w.host.close();
  const agents = new Agents();
  assert.deepEqual((await agents.commands('agy', w.cwd)).map((c) => c.name), ['goal', 'plan']);
  assert.ok((await agents.commands('agy', '/elsewhere')).some((c) => c.name === 'grill-me'));
});

test('a list is asked for once at a time, and a failure keeps the last one', async () => {
  let asked = 0;
  let fail = false;
  const agents = new Agents({ x: { id: 'x', bin: 'codex', commands: async () => (asked++, fail ? Promise.reject(new Error('no')) : [{ name: 'a' }]) } });
  const [one] = await Promise.all([agents.commands('x', '/p'), agents.commands('x', '/p')]);
  assert.deepEqual([one.length, asked], [1, 1]);
  fail = true;
  agents.commandLists.get('x /p').at = 0;
  assert.deepEqual([(await agents.commands('x', '/p')).length, asked], [1, 2]);
  assert.deepEqual(await agents.commands('x', '/q'), []);
});

test('claude: its list without what needs a terminal; a new start counts tokens anew', async () => {
  const { ClaudeDriver, commandsFrom } = await import('../host/src/agents/claude.js');
  const list = [{ name: 'compact', description: 'Free up', argumentHint: '<how>', builtin: true }, { name: 'model', description: 'm', builtin: true }, { name: 'color', description: 'c', builtin: true }, { name: '__x', description: '' }, { name: 'agents', description: '(removed) x' }, { name: 'mine', description: 'My own', argumentHint: '' }];
  assert.deepEqual(clean(commandsFrom(list)).map((c) => [c.name, c.note, c.hint]), [['compact', 'Free up', '<how>'], ['mine', 'My own', undefined]]);
  assert.equal(commandsFrom([{ name: 'model', description: 'your own command' }]).length, 1);

  const seen = { used: [], cleared: 0, commands: [] };
  const thread = { meta: { mode: 'ask', cwd: dir }, commands: [], session: (id) => (seen.session = id), used: (r) => seen.used.push(r.input), context() {}, turnEnded() {}, exited() {}, cleared: () => seen.cleared++, setCommands: (l) => (thread.commands = l) };
  const query = () => ({ async *[Symbol.asyncIterator]() {}, supportedCommands: async () => list, getContextUsage: async () => ({}) });
  const d = new ClaudeDriver(thread, { query });
  const result = (input) => d.on({ type: 'result', subtype: 'success', modelUsage: { m: { inputTokens: input, outputTokens: 1 } } });
  result(100);
  d.on({ type: 'conversation_reset', session_id: 'a', trigger: 'clear' });
  result(40);
  assert.deepEqual([seen.used, seen.cleared], [[100, 40], 1]);
  d.open();
  await until(() => thread.commands.length === 2);
  d.on({ type: 'system', subtype: 'commands_changed', commands: [{ name: 'new-skill', description: 'x' }] });
  assert.deepEqual(thread.commands.map((c) => c.name), ['new-skill']);
});
