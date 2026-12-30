// Finished sessions: which ones nobody needs any more, what keeps the others,
// and what is deleted, by itself after a while or when you ask for it.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { dir, until } from './app-helpers.js';
import { git, put, stage } from './play.js';

const { Tidy, endsAsking, isFinished, questionsIn, plannedThreads } = await import('../src/orchestrator/tidy.js');
const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');
const { Worktrees } = await import('../src/fleet/worktrees.js');
const { LocalTransport } = await import('../src/fleet/transports.js');
const transport = new LocalTransport();
const machine = { id: 'local', label: 'here', exec: (script, { timeoutMs, input } = {}) => transport.exec(script, timeoutMs, input) };
const commit = (root, file, text) => (put(root, file, text), git(root, 'add', '-A'), git(root, 'commit', '-qm', file));
function repo(name) {
  const root = path.join(fs.realpathSync(dir), name);
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  commit(root, 'base.txt', 'base\n');
  return { root };
}

// --- the rules by themselves -------------------------------------------------------

test('only a session with nothing open and nothing to lose is deleted', async () => {
  const { root } = repo('tidy');
  const w = `${root}-dirty`;
  const now = Date.now();
  const old = now - 1e6;
  const rest = { status: 'idle', lastState: 'done', created: old, lastTurnAt: old, doneAt: old, seenAt: old, asks: [], queue: [], agents: [], cwd: root };
  assert.equal(isFinished(rest), true);
  for (const more of [{ status: 'working' }, { status: 'waiting' }, { asks: [{}] }, { queue: [{}] }, { lastState: 'error' }, { lastState: 'interrupted' }, { limitedUntil: now + 1e5 }, { proposed: { id: 'p' } }, { plan: true }, { agents: [{}] }, { runs: ['r'] }, { cache: { until: now + 1e4 } }]) assert.equal(isFinished({ ...rest, ...more }), false, JSON.stringify(more));

  const threads = new Map();
  const m = { ...machine, threads, call: async () => assert.fail('what the conversation shows is no proof') };
  let hours = 24;
  const tasks = { items: [], of: () => tasks.items.at(-1) ?? null };
  const tidy = new Tidy({ fleet: { locate: (id) => ({ machine: m, thread: threads.get(id) }) }, settings: { get: () => ({ orchestrator: { tidyHours: hours } }) }, tasks, worktrees: { of: () => null }, wait: 1000 });
  tidy.since = old;
  threads.set('t', { id: 't', ...rest });
  assert.equal(tidy.free('t'), true);
  const kept = (name, change, back) => {
    change();
    assert.equal(tidy.free('t'), false, name);
    back();
    assert.equal(tidy.free('t'), true, `${name}, over`);
  };
  kept('open on a page', () => (tidy.watched = () => true), () => (tidy.watched = () => false));
  kept('you wrote there', () => (threads.get('t').lastTurnAt = now), () => (threads.get('t').lastTurnAt = old));
  kept('planned', () => (tidy.planned = () => new Set(['t'])), () => (tidy.planned = () => new Set()));
  kept('not read', () => (threads.get('t').unread = true), () => (threads.get('t').unread = false));
  Object.assign(threads.get('t'), { unread: true, settled: true });
  assert.equal(tidy.free('t'), true, 'put aside: it needs no reading');
  Object.assign(threads.get('t'), { unread: false, settled: false });
  const task = (x) => () => (tasks.items = [{ sessionId: 't', state: 'done', gate: { at: 1, own: true, files: 1, checks: [], look: 'clean' }, ...x }]);
  const none = () => (tasks.items = []);
  kept('a task that is not over', task({ state: 'working' }), none);
  kept('being checked', task({ gate: { step: 'look' } }), none);
  kept('open points', task({ gate: { at: 1, own: true, files: 1, look: ['x'] } }), none);
  kept('not in the project yet', task({}), none);
  task({ land: { merged: { into: 'main' } } })();
  assert.equal(tidy.free('t'), true, 'in the project');
  none();
  kept('switched off', () => (hours = 0), () => (hours = 24));
  kept('began just now', () => (tidy.since = now), () => (tidy.since = old));

  assert.deepEqual(plannedThreads({ plans: [{ run: { args: { thread: 'a' } } }, { done: { id: 'b' } }], schedules: [{ last: { session: 'c' } }], fleet: { resolve: () => assert.fail() } }), new Set(['a', 'b', 'c']));

  assert.equal(await tidy.kept('t'), true, 'committed on main');
  put(root, 'open.txt', 'x');
  assert.equal(await tidy.kept('t'), false, 'not committed');
  fs.rmSync(path.join(root, 'open.txt'));
  git(root, 'checkout', '-qb', 'side');
  commit(root, 'side.txt', 'x\n');
  assert.equal(await tidy.kept('t'), false, 'not merged');
  git(root, 'checkout', '-q', 'main');
  assert.equal(await tidy.kept('t'), true);
  threads.get('t').branch = 'side';
  assert.equal(await tidy.kept('t'), false, 'the branch it worked on, although another one is checked out now');
  git(root, 'merge', '-q', 'side');
  assert.equal(await tidy.kept('t'), true);
  threads.get('t').cwd = w;
  await assert.rejects(tidy.kept('t'), 'cannot be looked at');
});

test('whether an answer ends with a question', () => {
  for (const t of ['Done. Shall I merge it?', 'Which one do you want?\n\n1. This\n2. That', '**Soll ich das auch umbauen?**', 'Is that fine? Else tell me.']) assert.equal(endsAsking(t), true, t);
  for (const t of ['', 'Done.', 'The filter `a?b` works.', 'See https://example.com/x?y=1 for more', '```\nwhat?\n```\nDone.', `Why did it fail? ${'Because of this. '.repeat(60)}`]) assert.equal(endsAsking(t), false, t);
});

test('a question counts however much follows it', () => {
  const long = 'This one keeps the format and needs a migration. '.repeat(6);
  const options = `1. ${long}\n2. ${long}\n3. ${long}`;
  for (const t of [`Done.\n\nWhich variant do you want?\n\n${options}`, `**Which variant do you want?** ${options}`, `Soll ich A oder B nehmen?\n${options}`, `Which one?\n\`\`\`js\na ? b : c\n\`\`\`\n${options}`, `\`\`\`\nnever closed\n\nWhich one? ${options}`, 'Shall I deploy to https://example.com?', '_Shall I go on?_', 'Shall I rename `a`?']) assert.equal(endsAsking(t), true, t);
  for (const t of [options, `See https://example.com/x?y=1\n${options}`, `\`\`\`js\na ? b : c\n\`\`\`\n${options}`, `~~~\nwhat?\n~~~\n${options}`, 'It is `a ? b : c` now, and x?.y there.']) assert.equal(endsAsking(t), false, t);
  assert.deepEqual(questionsIn(`Done. **Which variant do you want?**\n${options}\n- And when?`), ['Which variant do you want?', 'And when?']);
});

test('what an agent asked is open until somebody writes to it, also when it went on by itself', async () => {
  let items = [];
  const page = ({ limit, before }) => {
    const end = before ? items.findIndex((i) => i.id === before) : items.length;
    return { items: items.slice(Math.max(0, end - limit), end), more: end > limit };
  };
  const tidy = new Tidy({ fleet: { locate: () => ({ machine: { call: async (_, p) => page(p) }, thread: { id: 't' } }) } });
  const asks = async (...list) => {
    items = list.flat().map((i, n) => ({ id: `i${n}`, ...i }));
    return (await tidy.said('t')).questions;
  };
  const [you, end] = [{ type: 'user', text: 'Why?' }, { type: 'turn' }];
  const says = (text) => ({ type: 'text', text });
  const tools = Array.from({ length: 150 }, () => ({ type: 'tool' }));
  assert.deepEqual(await asks(you, says('Which one?'), end, says('The build is through.'), end), ['Which one?']);
  assert.deepEqual(await asks(you, says('Which one?'), end, tools, says('The build is through.'), end), ['Which one?'], 'far back');
  assert.deepEqual(await asks(you, says('Which one?'), end, you, says('Done.'), end), [], 'answered');
  assert.deepEqual(await asks(you, says('Is it the cache?'), tools, says('It was.'), end), [], 'thinking aloud on the way');
  // What Vicar's code sends by itself is no answer; what somebody wrote is.
  for (const more of [{ source: 'vicar' }, { source: 'orchestrator' }, { source: 'limit' }, { source: 'restart' }]) assert.deepEqual(await asks(you, says('Which one?'), end, { ...you, ...more }, says('Fixed.'), end), ['Which one?'], more.source);
  for (const more of [{ source: 'user' }, { source: 'orchestrator', show: 'The first.' }]) assert.deepEqual(await asks(you, says('Which one?'), end, { ...you, ...more }, says('Done.'), end), [], more.source);
  // However the turns ended.
  const auto = { ...you, source: 'orchestrator' };
  for (const state of ['error', 'interrupted']) {
    const cut = { type: 'turn', state };
    assert.deepEqual(await asks(you, says('Which one?'), end, auto, cut, auto, tools, cut), ['Which one?'], `${state} later`);
    assert.deepEqual(await asks(you, says('Which one?'), cut), ['Which one?'], `${state} right after it`);
  }
  // A card that was taken back is not answered, unless the same was asked again.
  const card = (state, question = 'A or B?') => ({ type: 'ask', kind: 'question', state, title: question, questions: [{ question }] });
  assert.deepEqual(await asks(you, card('withdrawn'), { type: 'turn', state: 'interrupted' }, auto, says('Done.'), end), ['A or B?']);
  assert.deepEqual(await asks(you, card('withdrawn'), card('answered'), says('Done.'), end), []);
  assert.deepEqual(await asks(you, { ...card('withdrawn'), kind: 'approval' }, says('Done.'), end), [], 'a permission is no question');
});

test('a copy somebody took away by hand counts by its branch', async () => {
  const { root } = repo('byhand');
  const copy = { machineId: 'local', root, path: `${root}-copy`, branch: 'vicar/x', base: 'main' };
  git(root, 'branch', copy.branch);
  const t = { id: 't', cwd: copy.path, copy: { path: copy.path } };
  const tidy = new Tidy({ worktrees: { of: () => copy, look: async () => null }, fleet: { locate: () => ({ machine, thread: t }) } });
  assert.equal(await tidy.atRisk('t'), null, 'merged');
  git(root, 'checkout', '-q', copy.branch);
  commit(root, 'x.txt', 'x\n');
  git(root, 'checkout', '-q', 'main');
  assert.match(await tidy.atRisk('t'), /vicar\/x are not merged/);
  git(root, 'branch', '-D', copy.branch);
  assert.match(await tidy.atRisk('t'), /its branch vicar\/x are gone/);
});

test('the branch the agent went on to counts too, whether its copy is there or not', async () => {
  const { root } = repo('switched');
  const copy = { machineId: 'local', root, path: `${root}-copy`, branch: 'vicar/x', base: git(root, 'rev-parse', 'HEAD').trim(), from: 'main' };
  const t = { id: 't', cwd: copy.path, copy: { path: copy.path }, branch: 'feature/y' };
  const worktrees = new Worktrees(path.join(dir, 'switched-copies.json'));
  worktrees.of = () => copy;
  const tidy = new Tidy({ worktrees, fleet: { locate: () => ({ machine, thread: t }) } });
  git(root, 'worktree', 'add', '-qb', copy.branch, copy.path);
  git(copy.path, 'checkout', '-qb', 'feature/y');
  commit(copy.path, 'y.txt', 'y\n');
  assert.match(await tidy.atRisk('t'), /feature\/y are not merged/);
  git(copy.path, 'checkout', '-q', copy.branch);
  assert.match(await tidy.atRisk('t'), /feature\/y are not merged/, 'another one is checked out now');
  git(root, 'worktree', 'remove', copy.path);
  assert.match(await tidy.atRisk('t'), /feature\/y are not merged/, 'removed by hand');
  git(root, 'merge', '-q', 'feature/y');
  assert.equal(await tidy.atRisk('t'), null, 'merged');
  git(root, 'branch', '-d', 'feature/y');
  assert.match(await tidy.atRisk('t'), /its branch feature\/y are gone/);
  Object.assign(copy, { gone: true, ref: 'feature/y' });
  assert.equal(await tidy.atRisk('t'), null, 'Vicar took it away after the merge');
});

test('only a plain "clean and merged" from git lets a session go', async () => {
  const { root } = repo('proof');
  const t = { id: 't', cwd: root };
  const m = { ...machine, call: async () => assert.fail('not asked') };
  const tidy = new Tidy({ worktrees: { of: () => null }, fleet: { locate: () => ({ machine: m, thread: t }) } });
  const safe = () => tidy.kept('t').catch(() => 'cannot tell');
  assert.equal(await safe(), true);
  const at = async (cwd, expected, name) => {
    t.cwd = cwd;
    assert.equal(await safe(), expected, name);
    t.cwd = root;
  };
  put(root, 'sub/a.txt', 'a');
  assert.equal(await safe(), false, 'a new file');
  git(root, 'config', 'status.showUntrackedFiles', 'no');
  assert.equal(await safe(), false, 'also when git is told to keep quiet about it');
  put(root, '.gitignore', 'data/\n');
  commit(root, 'sub/a.txt', 'a');
  put(root, 'data/x', 'x');
  await at(path.join(root, 'sub'), true, 'a folder in it');
  await at(path.join(root, 'data'), false, 'a folder it ignores');
  git(root, 'update-index', '--assume-unchanged', 'base.txt');
  put(root, 'base.txt', 'new\n');
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(await safe(), false, 'a file git does not look at');
  git(root, 'update-index', '--no-assume-unchanged', 'base.txt');
  git(root, 'checkout', '-q', 'base.txt');
  assert.equal(await safe(), true);
  git(root, 'update-index', '--add', '--cacheinfo', `160000,${git(root, 'rev-parse', 'HEAD')},lib`);
  git(root, 'commit', '-qm', 'lib');
  fs.mkdirSync(path.join(root, 'lib'));
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(await safe(), false, 'a submodule');
  git(root, 'reset', '-q', '--hard', 'HEAD^');
  assert.equal(await safe(), true);

  const plain = path.join(path.dirname(root), 'proof-outside');
  fs.mkdirSync(plain);
  await at(plain, 'cannot tell', 'no repository');
  m.kind = 'remote';
  assert.equal(await safe(), false, 'only reached over SSH');
  m.kind = 'local';
  t.via = { id: 'box' };
  assert.equal(await safe(), false);
  delete t.via;
  m.exec = async () => Promise.reject(new Error('offline'));
  assert.equal(await safe(), 'cannot tell');
  m.exec = machine.exec;
  fs.writeFileSync(path.join(root, '.git/index'), 'broken');
  assert.notEqual(await safe(), true, 'git fails');
});

// --- with the whole server ---------------------------------------------------------

let s;
let o; // its orchestrator
const asked = [];
before(async () => {
  const { start } = Orchestrator.prototype;
  Orchestrator.prototype.start = function (...a) {
    o = this;
    return start.apply(this, a);
  };
  s = await stage({ times: { tidy: 700 } });
  await s.v.api('PUT', '/api/settings', { notifications: { announceDone: false } });
  o.runner.ctx.confirm = async (a) => (asked.push(a), answer);
  s.play.worker = async ({ text, t, put: write, say }) => {
    const file = /write (\S+)/.exec(text)?.[1];
    if (file) write(file, 'x\n');
    if (/hit the limit/.test(text)) return void (await t.turnEnded({ state: 'error', error: 'Usage limit reached', code: 'limit', until: Date.now() + 3_600_000 }));
    if (/build behind/.test(text)) t.item({ id: 'bg', type: 'tool', kind: 'command', title: 'build', status: 'running', background: true });
    say(/say "(.*)"/.exec(text)?.[1] ?? 'ok');
  };
});
after(() => s.end());
let answer = true;
const has = (id) => s.world.host.threads.has(id.replace('local/', ''));
const user = (tool, args) => o.runner.run(tool, args, { turnKind: 'user' });
const del = (...threads) => user('thread', { do: 'delete', threads });
const settle = (id) => s.world.host.call('thread.update', { thread: id.replace('local/', ''), settled: true });
/** A thread of yours that finished its turn. */
async function finished(cwd, title, text = 'hello', { end = 'done', ...more } = {}) {
  const { body } = await s.v.api('POST', '/api/threads', { machine: 'local', cwd, agent: 'claude', title, text, ...more });
  const id = body.thread;
  await until(() => s.world.get(id).summary().doneAt && o.fleet.locate(id).thread?.lastState === end);
  return id;
}

test('"which sessions still need something, and delete the finished ones": all are looked at, only finished ones go', async () => {
  const { root } = repo('overview');
  const { root: other } = repo('overview-dirty');
  const [open, aside, question, copy, dirty] = [await finished(root, 'Open one'), await finished(root, 'Put aside'), await finished(root, 'Asks back', 'say "Done. Shall I merge it?"'), await finished(root, 'Not merged', 'write new.txt', { worktree: true }), await finished(other, 'Not committed', 'write x.txt')];
  const { cwd } = s.world.get(copy).meta;
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'new');
  const [limit, limited] = [await finished(root, 'At the limit', 'hit the limit', { end: 'error' }), await finished(root, 'Goes on', 'hit the limit', { end: 'error' })];
  s.world.get(limited).meta.queue = [{ id: 'u', text: 'go on', source: 'limit' }];
  s.world.get(limited).changed();
  await settle(aside);
  await until(() => o.fleet.locate(aside).thread.settled && o.fleet.locate(limited).thread.queue.length);

  const res = await user('look', {});
  assert.equal(res.ok, true, res.text);
  const at = {};
  for (const part of res.text.split('\n\n')) for (const m of part.matchAll(/^- (\S+) \|.*(?:\n  why: (.*))?/gm)) at[m[1]] = `${part.split(/[ ,]/)[0]}: ${m[2] ?? ''}`;
  assert.deepEqual([at[open], at[aside]], ['Finished: ', 'Finished: '], 'also the settled one');
  assert.match(at[question], /^Need: .*asks the user something: “Shall I merge it\?”/);
  assert.match(at[copy], /^Kept: .*not merged/);
  assert.match(at[dirty], /^Kept: .*not committed/);
  assert.match(at[limit], /^Need: .*usage limit/);
  assert.match(at[limited], /^At: .*goes on by itself/);

  // You are asked once for all; whatever it names, only what is finished goes.
  const all = [open, aside, question, copy, dirty, limit];
  answer = false;
  const n = asked.length;
  assert.match((await del(...all)).text, /declined/);
  assert.equal(asked.length, n + 1);
  assert.match(asked.at(-1).detail, /Open one[\s\S]*Put aside/);
  assert.equal(all.every(has), true);
  answer = true;
  const { text } = await del(...all);
  assert.deepEqual(all.map(has), [false, false, true, true, true, true], text);
  for (const re of [/Not deleted: .*Asks back.*asks the user/, /Not merged.*not merged/, /Not committed.*not committed/, /At the limit.*usage limit/]) assert.match(text, re);

  // One that you name by itself goes, as you agreed; its commits stay on their branch.
  const { branch } = s.world.get(copy).meta.copy;
  assert.match((await del(copy)).text, /^Deleted /);
  assert.equal(has(copy), false);
  assert.match(git(root, 'ls-tree', '--name-only', branch), /new\.txt/);
});

test('a finished turn whose command still runs in the background is not finished', async () => {
  const { root } = repo('behind');
  const id = await finished(root, 'Builds', 'build behind');
  const t = s.world.get(id);
  const { tidy } = o.runner.ctx;
  const stays = () => tidy.remains(id, { asked: true });
  assert.equal(t.status, 'idle');
  assert.ok(await stays());
  t.item({ id: 'bg', status: 'done' });
  assert.ok(await stays(), 'the agent is about to take it up');
  t.turnStarted();
  await t.turnEnded();
  await until(() => o.fleet.locate(id).thread.doneAt === t.meta.doneAt);
  // A host too old to say so: an open process may have something running.
  const { summary } = t;
  t.summary = () => ({ ...summary.call(t), background: undefined });
  assert.ok(await stays(), 'not known');
  delete t.summary;
  assert.equal(await stays(), null);
});

test('finished sessions go by themselves after a while, said in the conversation; the others stay', async () => {
  const { root } = repo('sessions');
  const [talk, copy, aside, question] = [await finished(root, 'Only talk'), await finished(root, 'Unmerged', 'write open.txt', { worktree: true }), await finished(root, 'Laid aside'), await finished(root, 'Question', 'say "Done. Shall I do the rest?"')];
  await settle(aside);
  for (const id of [talk, copy, aside, question]) {
    await s.world.host.call('thread.seen', { thread: id.replace('local/', '') });
    s.world.get(id).meta.updated = 0; // as if ten idle minutes had passed: its process ends
    s.world.host.closeIdle();
  }
  const { tidy } = o.runner.ctx;
  // Never means never.
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(has(talk), true);
  await s.v.api('PUT', '/api/settings', { orchestrator: { tidyHours: 24 } });
  await until(() => tidy.since);
  assert.equal(has(talk), true, 'counts from when it was switched on');
  await until(() => !has(talk) && !has(aside), 12_000);
  const told = async (re) => (await s.boot()).transcript.some((e) => e.role === 'event' && re.test(e.text));
  await until(() => told(/Tidied up: .*Only talk/));
  assert.deepEqual([has(copy), has(question)], [true, true]);
  assert.equal(await told(/Tidied up: .*(?:Unmerged|Question)/), false);
  await s.v.api('PUT', '/api/settings', { orchestrator: { tidyHours: 0 } });
});
