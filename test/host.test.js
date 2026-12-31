// The host (host/): threads, their queue, questions, plans and what a restart
// leaves of them, with an agent of the tests in place of a real one.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { tempDir } from './helpers.js';
import { fakeAgents } from './fake-agent.js';

const dir = tempDir();
process.env.VICAR_HOST_DIR = path.join(dir, 'state');
process.env.VICAR_DATA_DIR = path.join(dir, 'data');
process.env.VICAR_LOG_LEVEL = 'error';
const { Host } = await import('../host/src/host.js');
const { Store } = await import('../host/src/store.js');
const { UsageLog } = await import('../host/src/usage.js');
const { serve } = await import('../host/src/server.js');
const { titleFrom, PLAN_PREFIX, CONTINUE_TEXT } = await import('../host/src/thread.js');
const { HostClient } = await import('../src/fleet/host-client.js');
const gitOfHost = await import('../host/src/git.js');
const gitOfCheck = await import('../src/fleet/changes.js');

let n = 0;
function world(name = `w${++n}`) {
  const root = path.join(dir, name);
  const cwd = path.join(root, 'shop');
  fs.mkdirSync(cwd, { recursive: true });
  const { agents, drivers } = fakeAgents();
  const make = () => listen(new Host({ store: new Store(path.join(root, 'threads')), agents, usage: new UsageLog(path.join(root, 'usage.jsonl')) }));
  return { root, cwd, agents, drivers, make, host: make() };
}
// Every event counts once, also one that came before it is waited for.
const heard = new WeakMap();
const listen = (host) => {
  const list = [];
  heard.set(host, list);
  host.on('event', (name, data) => list.push({ name, data }));
  return host;
};
const once = (host, name, thread) =>
  until(() => {
    const list = heard.get(host);
    const at = list.findIndex((e) => e.name === name && e.data?.thread === thread);
    return at >= 0 && list.splice(at, 1)[0].data;
  });
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const until = async (fn) => {
  for (let i = 0; i < 500; i++) {
    const v = fn();
    if (v) return v;
    await tick(10);
  }
  throw new Error('waited in vain');
};
const types = (host, id, parent) => host.threads.get(id).read({ parent }).items.map((i) => i.type);

test('a turn: the prompt, the streamed answer, tokens and an unread mark', async () => {
  const { host, cwd } = world();
  const t = await host.call('thread.create', { agent: 'fake', cwd, text: 'say hi\nmore' });
  assert.equal(t.status, 'working');
  assert.equal(t.title, 'say hi');
  const end = await once(host, 'ended', t.id);
  assert.deepEqual([end.state, end.reply], ['done', 'You said: say hi\nmore']);
  const now = await host.call('thread.get', { thread: t.id });
  assert.deepEqual([now.status, now.unread, now.usage.tokens, now.context.max], ['idle', true, 15, 1000]);
  assert.deepEqual(types(host, t.id), ['user', 'text', 'turn']);
  await host.call('thread.seen', { thread: t.id });
  assert.equal((await host.call('thread.get', { thread: t.id })).unread, false);
  const [row] = await host.call('usage.stats', {});
  assert.deepEqual([row.agent, row.model, row.input, row.cwd], ['fake', 'fake-1', 10, cwd]);
  host.close();
});

test('while it works, a message waits its turn, or goes in at once when you steer', async () => {
  const { host, cwd, drivers } = world();
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, text: 'hold' });
  const d = await until(() => drivers[0]);
  await until(() => d.got.length);
  assert.ok((await host.call('thread.send', { thread: id, text: 'second' })).queued);
  const third = await host.call('thread.send', { thread: id, text: 'third' });
  assert.deepEqual(await host.call('thread.send', { thread: id, text: 'btw', steer: true }), { steered: true });
  assert.deepEqual(d.steered, ['btw']);
  assert.equal(await host.call('thread.sendQueued', { thread: id, id: third.queued }), true, 'a waiting one can go in, too');
  assert.deepEqual(d.steered, ['btw', 'third']);
  d.finish();
  await once(host, 'ended', id);
  assert.equal((await once(host, 'ended', id)).reply, 'You said: second');
  assert.deepEqual(d.got, ['hold', 'second']);
  host.close();
});

test('stopping it keeps what waits until you send again', async () => {
  const { host, cwd, drivers } = world();
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, text: 'hold' });
  await until(() => drivers[0]?.got.length);
  const { queued } = await host.call('thread.send', { thread: id, text: 'next' });
  await host.call('thread.interrupt', { thread: id });
  await once(host, 'ended', id);
  const t = await host.call('thread.get', { thread: id });
  assert.deepEqual([t.status, t.lastState, t.queue.length], ['idle', 'interrupted', 1]);
  const turn = await host.call('thread.sendQueued', { thread: id, id: queued });
  const end = await once(host, 'ended', id);
  assert.deepEqual([end.turn, end.reply], [turn, 'You said: next'], 'it gives the turn that began');
  host.close();
});

test('an approval waits for you; a refusal carries your words', async () => {
  const { host, cwd, drivers } = world();
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, text: 'approve' });
  const { item } = await once(host, 'ask', id);
  let t = await host.call('thread.get', { thread: id });
  assert.deepEqual([t.status, t.asks[0].title], ['waiting', 'rm build']);
  await assert.rejects(host.call('thread.answer', { thread: id, ask: item.id, reply: { decision: 'always' } }), /Allow or deny/);
  await host.call('thread.answer', { thread: id, ask: item.id, reply: { decision: 'deny', message: 'move it instead' } });
  await assert.rejects(host.call('thread.answer', { thread: id, ask: item.id, reply: { decision: 'allow' } }), /no longer open/);
  await once(host, 'ended', id);
  assert.deepEqual(drivers[0].replies, [{ decision: 'deny', message: 'move it instead' }]);
  t = await host.call('thread.get', { thread: id });
  assert.deepEqual([t.status, t.asks.length], ['idle', 0]);
  host.close();
});

test('a question needs an answer to each part; stopping the turn takes it back', async () => {
  const { host, cwd, drivers } = world();
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, text: 'question' });
  let ask = (await once(host, 'ask', id)).item;
  await assert.rejects(host.call('thread.answer', { thread: id, ask: ask.id, reply: { answers: { 'Which color?': 'red' } } }), /missing: Which sizes/);
  await host.call('thread.answer', { thread: id, ask: ask.id, reply: { answers: { 'Which color?': ' red ', 'Which sizes?': ['S', 'L'] } } });
  await once(host, 'ended', id);
  assert.deepEqual(drivers[0].replies[0].answers, { 'Which color?': 'red', 'Which sizes?': ['S', 'L'] });
  await host.call('thread.send', { thread: id, text: 'question' });
  ask = (await once(host, 'ask', id)).item;
  await host.call('thread.interrupt', { thread: id });
  await tick();
  assert.equal(host.threads.get(id).items.get(ask.id).state, 'withdrawn');
  assert.equal(drivers[0].replies[1], null);
  host.close();
});

test('a plan stops the agent; it is carried out here or in a new thread', async () => {
  const { host, cwd, drivers } = world();
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, plan: true, model: 'fake-1', text: 'plan' });
  const told = await once(host, 'ended', id);
  const plan = host.threads.get(id).read().items.find((i) => i.type === 'plan');
  assert.deepEqual([plan.state, plan.text], ['open', '# Do it']);
  assert.deepEqual(told.plan, { id: plan.id, text: '# Do it' });
  assert.equal(host.threads.get(id).summary().proposed.id, plan.id);
  const made = await host.call('thread.implement', { thread: id, item: plan.id, fresh: true });
  await once(host, 'ended', made.id);
  assert.deepEqual([made.parent, made.model, made.plan], [id, 'fake-1', false]);
  assert.equal(drivers[1].got[0], `${PLAN_PREFIX}# Do it`);
  assert.equal(host.threads.get(id).items.get(plan.id).in, made.id);
  assert.equal(host.threads.get(id).summary().proposed, null);
  await assert.rejects(async () => host.call('thread.implement', { thread: id, item: plan.id }), /no longer open/);
  await host.call('thread.send', { thread: id, text: 'plan' });
  await once(host, 'ended', id);
  const next = host.threads.get(id).read().items.findLast((i) => i.type === 'plan');
  await host.call('thread.implement', { thread: id, item: next.id });
  await once(host, 'ended', id);
  assert.equal(host.threads.get(id).meta.plan, false);
  assert.equal(drivers[0].got[2], `${PLAN_PREFIX}# Do it`);
  host.close();
});

test('a subagent has its own level, and its end is told', async () => {
  const { host, cwd } = world();
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, text: 'subagent' });
  await once(host, 'ended', id);
  const sub = host.threads.get(id).read().items.find((i) => i.type === 'subagent');
  assert.deepEqual([sub.status, sub.title], ['done', 'Look around']);
  assert.deepEqual(types(host, id), ['user', 'subagent', 'text', 'turn'], 'what it said is not in the thread itself');
  assert.deepEqual(types(host, id, sub.id), ['text']);
  host.close();
});

test('what a turn changed is kept as a diff, without touching the repository', async () => {
  const { host, cwd } = world();
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'first');
  fs.writeFileSync(path.join(cwd, 'mine.txt'), 'not from the agent\n');
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, text: 'write a.txt two' });
  await once(host, 'ended', id);
  const c = await until(() => host.threads.get(id).read().items.find((i) => i.type === 'changes'));
  assert.deepEqual(c.files, [{ path: 'a.txt', add: 1, del: 1 }], 'your own change from before is not among them');
  assert.match((await host.call('thread.diff', { thread: id, item: c.id })).diff, /-one\n\+two/);
  assert.equal(git('status', '--porcelain'), ' M a.txt\n?? mine.txt\n', 'nothing was staged');
  assert.equal((await host.call('thread.get', { thread: id })).branch, 'main');
  host.close();
});

test('a change of the same size in the same second is seen, by the host and by the check of a result', async () => {
  const { cwd } = world();
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd });
  const file = path.join(cwd, 'a.txt');
  const write = (text) => (fs.writeFileSync(file, text), fs.utimesSync(file, 1_700_000_000, 1_700_000_000));
  git('init', '-q', '-b', 'main');
  git('config', 'core.trustctime', 'false'); // the time of the test itself must not give it away
  write('one\n');
  git('add', '.');
  git('commit', '-qm', 'first');
  fs.utimesSync(path.join(cwd, '.git/index'), 1_700_000_000, 1_700_000_000);
  const machine = { exec: async (script) => execFileSync('sh', ['-c', script], { encoding: 'utf8' }) };
  for (const look of [() => gitOfHost.snapshot(cwd), () => gitOfCheck.snapshot(machine, cwd)]) {
    write('one\n');
    const before = await look();
    write('two\n');
    assert.notEqual((await look()).tree, before.tree);
  }
});

test('at a usage limit the queue waits for the reset, and the thread can go on by itself', async () => {
  const { host, cwd, drivers } = world();
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, autoContinue: true, text: 'limit' });
  const end = await once(host, 'ended', id);
  assert.deepEqual([end.state, end.code], ['error', 'limit']);
  await host.call('thread.send', { thread: id, text: 'after it' });
  const t = host.threads.get(id);
  assert.deepEqual(t.meta.queue.map((q) => q.source ?? q.text), ['limit', 'after it']);
  assert.equal(t.status, 'idle');
  t.meta.limitedUntil = Date.now() - 1;
  t.drain();
  await once(host, 'ended', id);
  await once(host, 'ended', id);
  assert.match(drivers[0].got[1], /^Continue where you left off/);
  assert.equal(drivers[0].got[2], 'after it');
  host.close();
});

test('a restart in the middle of a turn: it goes on, but not forever', async () => {
  const w = world();
  const { id } = await w.host.call('thread.create', { agent: 'fake', cwd: w.cwd, text: 'approve' });
  await once(w.host, 'ask', id);
  w.host.close();
  for (let i = 1; i <= 3; i++) {
    const host = w.make();
    const t = host.threads.get(id);
    assert.equal(t.read().items.find((x) => x.type === 'ask').state, 'withdrawn');
    t.makeDriver = () => new (class {
      send(m) {
        this.text = m.text;
      }
      close() {}
    })();
    host.begin();
    if (i <= 2) {
      await until(() => t.driver?.text === CONTINUE_TEXT);
      assert.equal(t.status, 'working');
    } else {
      assert.equal(t.status, 'idle');
      assert.match(t.read().items.at(-1).text, /several restarts/);
    }
    host.close();
  }
});

test('a damaged line in a conversation costs only that line', () => {
  const store = new Store(path.join(dir, 'damaged'));
  store.append('t_a', [{ id: 'a', text: 'one' }]);
  fs.appendFileSync(store.file('t_a', 'items.jsonl'), '{"id":"b","te\n');
  store.append('t_a', [{ id: 'c' }, { id: 'a', text: 'two' }]);
  assert.deepEqual([...store.loadItems('t_a').values()], [{ id: 'a', text: 'two' }, { id: 'c' }]);
});

test('titles come from the first line that says something', () => {
  assert.equal(titleFrom('\n## Fix the login\nplease'), 'Fix the login');
  assert.equal(titleFrom('/review the shop'), 'the shop');
  assert.ok(titleFrom('word '.repeat(40)).length <= 60);
});

test('over the socket: only watchers get the conversation, and tools reach Vicar and back', async () => {
  const { host, cwd, drivers, root } = world();
  const file = path.join(root, 'host.sock');
  const server = await serve(host, file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'nobody else can open it');
  const connect = async () => new HostClient(await new Promise((r) => {
    const s = net.connect(file, () => r(s));
  }));
  const [a, b] = [await connect(), await connect()];
  await Promise.all([a.call('subscribe'), b.call('subscribe')]);
  const seen = { a: [], b: [] };
  a.on('items', (d) => seen.a.push(d));
  b.on('items', (d) => seen.b.push(d));
  const { id } = await a.call('thread.create', { agent: 'fake', cwd, toolkit: 'orchestrator' });
  await a.call('thread.watch', { thread: id });
  const ended = new Promise((r) => b.on('ended', r));
  await b.call('thread.send', { thread: id, text: 'hello' });
  assert.equal((await ended).reply, 'You said: hello');
  assert.ok(seen.a.some((d) => d.items?.[0].type === 'user') && seen.a.some((d) => d.delta));
  assert.equal(seen.b.length, 0);
  await assert.rejects(a.call('nothing'), { code: 'unknown_method' });

  const t = host.threads.get(id);
  assert.equal((await host.callTool(t, 'say', {})).ok, false, 'Vicar offers nothing yet');
  await a.call('tools.offer', { name: 'orchestrator', tools: [{ name: 'say' }] });
  a.on('tool', (c) => a.call('tool.result', { id: c.id, ok: true, text: `${c.name} ${c.args.text}` }));
  assert.deepEqual(await host.callTool(t, 'say', { text: 'hi' }), { ok: true, text: 'say hi' });
  a.removeAllListeners('tool');
  const cut = host.callTool(t, 'say', {});
  await tick();
  a.close();
  assert.match((await cut).text, /disconnected/);
  assert.equal(drivers.length, 1);
  b.close();
  server.closeAll();
  host.close();
});

test('a task is over only when the subagents in the background are', async () => {
  const { host, cwd, drivers } = world();
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, text: 'background work', taskId: 'k1' });
  const first = await once(host, 'ended', id);
  assert.deepEqual([first.more, first.tasks], [true, []]);
  assert.deepEqual((await host.call('thread.get', { thread: id })).turnTasks, ['k1']);
  drivers[0].finish();
  const last = await once(host, 'ended', id);
  assert.deepEqual([last.more, last.tasks, last.reply], [false, ['k1'], 'All of it']);
  assert.deepEqual((await host.call('thread.get', { thread: id })).turnTasks, []);
  // One whose agent ends before that is over, too.
  await host.call('thread.send', { thread: id, text: 'background again', taskId: 'k2' });
  await once(host, 'ended', id);
  const over = once(host, 'ended', id);
  host.threads.get(id).closeDriver();
  assert.deepEqual((await over).tasks, ['k2']);
  host.close();
});

test('a question about a plan with subagents in the background: the plan waits again at the real end, however that comes', async () => {
  const { host, cwd, drivers } = world();
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, plan: true, text: 'plan' });
  await once(host, 'ended', id);
  const { id: plan } = host.get(id).summary().proposed;
  for (const end of [() => drivers[0].finish(), () => host.get(id).closeDriver()]) {
    await host.call('thread.send', { thread: id, text: 'background why' });
    const first = await once(host, 'ended', id);
    assert.deepEqual([first.more, first.plan, host.get(id).summary().proposed, host.get(id).summary().answers], [true, undefined, null, plan]);
    const over = once(host, 'ended', id);
    end();
    assert.deepEqual((await over).plan, { id: plan, text: '# Do it', asked: true });
    assert.equal(host.get(id).summary().proposed.id, plan);
  }
  host.close();
});

test('a message the agent cannot take right now waits instead of getting lost', async () => {
  const { host, cwd, drivers } = world();
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, text: 'hold' });
  await until(() => drivers[0]?.got.length);
  drivers[0].deaf = true;
  assert.ok((await host.call('thread.send', { thread: id, text: 'btw', steer: true })).queued);
  drivers[0].finish();
  await until(() => drivers[0].got.includes('btw'));
  host.close();
});

test('stopped before the agent got the message: it never gets it', async () => {
  const { host, cwd, drivers } = world();
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, text: 'one' });
  await once(host, 'ended', id);
  const sent = host.call('thread.send', { thread: id, text: 'two' });
  await host.call('thread.interrupt', { thread: id });
  await sent;
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual([drivers[0].got, host.threads.get(id).meta.lastState], [['one'], 'interrupted']);
  host.close();
});

test('a thread that works on another machine does not need its folder here', async () => {
  const { host } = world();
  const via = { id: 'box', command: ['enter', 'conf', '/srv/only-there'], args: [] };
  const t = await host.call('thread.create', { agent: 'fake', cwd: '/srv/only-there', via });
  assert.equal(t.cwd, '/srv/only-there');
  await assert.rejects(host.call('thread.create', { agent: 'fake', cwd: '/srv/only-there' }), /There is no folder \/srv\/only-there/);
  host.close();
});

const item = (host, id, x) => host.get(id).items.get(x);

test('a new copy is set up before the agent starts; it hears of a failure', async () => {
  const { host, cwd, drivers } = world();
  const setup = [{ name: 'Setup', command: 'echo ready > made; printf "\\033[32mgreen\\033[0m\\n"', dir: cwd }];
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, setup, text: 'go' });
  assert.deepEqual(drivers, [], 'the agent waits');
  await once(host, 'ended', id);
  assert.equal(fs.readFileSync(path.join(cwd, 'made'), 'utf8'), 'ready\n');
  const [, step] = host.get(id).read().items;
  assert.deepEqual([step.title, step.status, step.output, step.action], ['Setup', 'done', 'green\n', true]);
  assert.deepEqual(drivers[0].got, ['go']);
  await host.call('thread.send', { thread: id, text: 'again' });
  await once(host, 'ended', id);
  assert.equal(host.get(id).read().items.filter((i) => i.action).length, 1, 'only once');

  const bad = await host.call('thread.create', { agent: 'fake', cwd, setup: [{ name: 'Setup', command: 'echo no such package; exit 3', dir: cwd }, { name: 'Never', command: 'touch never', dir: cwd }], text: 'go' });
  await once(host, 'ended', bad.id);
  assert.match(drivers[1].got[0], /^go\n\n\[Vicar ran .* exit code 3: echo no such package; exit 3\n.*\nno such package/s);
  assert.equal(host.get(bad.id).read().items[0].text, 'go', 'your words stay yours');
  assert.equal(host.get(bad.id).read().items[1].status, 'error');
  assert.equal(fs.existsSync(path.join(cwd, 'never')), false);
  host.close();
});

test('stopped while it sets up, the next message does it again', async () => {
  const { host, cwd, drivers } = world();
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, setup: [{ name: 'Setup', command: 'echo x >> tries; [ -e go ] || sleep 30', dir: cwd }], text: 'one' });
  // Its content, not only the file: the shell makes that before it writes.
  await until(() => fs.existsSync(path.join(cwd, 'tries')) && fs.readFileSync(path.join(cwd, 'tries'), 'utf8') === 'x\n');
  await host.call('thread.interrupt', { thread: id });
  assert.equal((await once(host, 'ended', id)).state, 'interrupted');
  assert.deepEqual(drivers, []);
  await until(() => !host.get(id).runs.size);
  fs.writeFileSync(path.join(cwd, 'go'), '');
  await host.call('thread.send', { thread: id, text: 'two' });
  await once(host, 'ended', id);
  assert.equal(fs.readFileSync(path.join(cwd, 'tries'), 'utf8'), 'x\nx\n');
  assert.deepEqual(drivers[0].got, ['two']);
  host.close();
});

test('a thread says whether something of its agent runs on after the turn', async () => {
  const { host, cwd } = world();
  const { id } = await host.call('thread.create', { agent: 'fake', cwd, text: 'hi' });
  await once(host, 'ended', id);
  const t = host.get(id);
  const background = async () => (await host.call('thread.get', { thread: id })).background;
  assert.deepEqual([await background(), t.summary().running], [false, true], 'a process at rest');
  const turn = async (item) => (t.turnStarted(), item && t.item({ type: 'tool', kind: 'command', title: 'build', status: 'running', ...item }), await t.turnEnded());

  await turn({ id: 'a', background: true });
  assert.equal(await background(), true);
  t.item({ id: 'a', status: 'done' });
  assert.equal(await background(), true, 'the agent may take it up');
  await turn();
  assert.equal(await background(), false);

  // An agent that does not say so (Codex): its command has not ended when the turn does.
  await turn({ id: 'b' });
  await turn();
  assert.equal(await background(), true, 'also after another turn');
  t.settleMs = 20;
  t.item({ id: 'b', status: 'done', output: 'ok' });
  await tick(40);
  assert.equal(await background(), false, 'it did not take it up');

  await turn({ id: 'c', parent: 'sub' });
  assert.equal(await background(), true, 'one of a subagent');
  t.closeDriver();
  assert.equal(await background(), false, 'nothing runs without its process');
  host.close();
});

test('a command runs next to the agent until you stop it, with all it started', async () => {
  const { host, cwd, make } = world();
  const t = await host.call('thread.create', { agent: 'fake', cwd });
  const run = (command) => host.call('thread.run', { thread: t.id, name: 'Dev', command, dir: cwd, url: 'http://localhost:1' });
  const { id } = await run('sleep 60 & echo $! > pid; echo up; wait');
  await until(() => item(host, t.id, id).output === 'up\n');
  await host.call('thread.send', { thread: t.id, text: 'hi' });
  await once(host, 'ended', t.id);
  assert.equal(item(host, t.id, id).status, 'running', 'a turn that ends leaves it alone');
  assert.deepEqual((await host.call('thread.get', { thread: t.id })).runs.map((r) => [r.id, r.title, r.url]), [[id, 'Dev', 'http://localhost:1']]);
  assert.equal(await host.call('thread.stopRun', { thread: t.id, item: id }), true);
  await until(() => item(host, t.id, id).status === 'stopped');
  const pid = Number(fs.readFileSync(path.join(cwd, 'pid'), 'utf8'));
  const alive = () => {
    try {
      return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
    } catch {
      return false;
    }
  };
  if (process.platform === 'linux') await until(() => !alive());
  // The end of a long output counts.
  const long = await run('seq 1 20000');
  await until(() => item(host, t.id, long.id).status === 'done');
  assert.match(item(host, t.id, long.id).output, /19999\n20000\n$/);
  // Closed with the host: nothing seems to run after its restart.
  const last = await run('sleep 60');
  host.close();
  const again = make();
  assert.equal(item(again, t.id, last.id).status, 'stopped');
  assert.deepEqual((await again.call('thread.get', { thread: t.id })).runs, []);
  again.close();
});
