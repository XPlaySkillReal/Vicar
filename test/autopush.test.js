// What Ultra does by itself with checked work: merge and push, what holds it
// back, and which finished sessions it deletes. With the whole server, real
// repositories and a bare one as the server.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanUp, dir, fakeWorld, startVicar, until } from './app-helpers.js';

Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null' });
fs.writeFileSync(path.join(dir, 'gitconfig'), '[user]\nname = Test\nemail = test@example.com\n');
const ultraTimes = { tick: 100, soon: 20, settle: 300, poll: 30, retry: 100, silence: 300, course: 400, again: 60_000, tidy: 200, tidyWait: 1500 };

const { deploysOnPush, preparePush } = await import('../src/fleet/autopush.js');
const { findPrivate, readLog } = await import('../src/fleet/leaks.js');
const { routineGit } = await import('../src/orchestrator/approvals.js');
const { decide } = await import('../src/orchestrator/policy.js');
const { forbidden, wantsPush } = await import('../src/orchestrator/words.js');
const { Tidy, endsAsking, isFinished, questionsIn, plannedThreads } = await import('../src/orchestrator/tidy.js');
const { Worktrees } = await import('../src/fleet/worktrees.js');
const { LocalTransport } = await import('../src/fleet/transports.js');
const transport = new LocalTransport();
const machine = { id: 'local', label: 'here', exec: (script, { timeoutMs, input } = {}) => transport.exec(script, timeoutMs, input) };

const world = await fakeWorld();
let v;
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const put = (root, file, text) => (fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileSync(path.join(root, file), text));
const commit = (root, file, text, message = file) => (put(root, file, text), git(root, 'add', '-A'), git(root, 'commit', '-qm', message), git(root, 'rev-parse', 'HEAD'));
function repo(name, { deploy = false } = {}) {
  const root = path.join(fs.realpathSync(dir), name);
  const server = `${root}.git`;
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', server]);
  git(root, 'init', '-q', '-b', 'main');
  // Not deployed: what comes after the push is in deploy.test.js.
  if (!deploy) put(root, '.vicar.json', '{"deploy": false}\n');
  commit(root, 'base.txt', 'base\n', 'first');
  git(root, 'remote', 'add', 'origin', server);
  git(root, 'push', '-q', 'origin', 'main');
  return { root, server, there: () => git(server, 'rev-parse', 'main') };
}

// --- the agents: what they do is set by each test ----------------------------------------
const play = {};
const seen = [];
const { Driver } = world.agents.get('claude');
Driver.prototype.send = async function send({ text }) {
  const t = this.thread;
  const role = t.meta.role ?? 'worker';
  const tool = (name, args) => world.host.callTool(t, name, args);
  t.session('s1');
  if (role === 'orchestrator') seen.push(text);
  const turn = t.turn;
  await play[role]?.({ text, t, tool, put: (file, words) => put(t.meta.cwd, file, words) });
  if (role === 'orchestrator') t.item({ id: `m-${Math.random()}`, type: 'text', text: 'ok' });
  if (t.turn === turn) await t.turnEnded();
};
const criteria = (n) => Array.from({ length: n }, (_x, i) => ({ n: i + 1, state: 'met', proof: 'a.txt:1 shows it' }));
play.reviewer = async ({ text, tool }) => void (await tool('verdict', { criteria: criteria(/Criteria:\n([\s\S]*?)\n\n/.exec(text)[1].split('\n').length), problems: [] }));
/** One job with one item, finished as soon as it is ready. */
const conduct = (title, folder, more = {}) => {
  play.orchestrator = async ({ text, tool }) => {
    if (/User: go/.test(text)) assert.equal((await tool('job', { title, goal: 'a', criteria: ['a is there'], folder, items: [{ title: `${title} a`, prompt: 'a', criteria: ['a is there'] }], ...more })).ok, true);
    const ready = /All parts of job (j_\S+)/.exec(text)?.[1];
    if (ready) await tool('finish_job', { job: ready, summary: 'All there.' });
  };
};
const boot = async () => (await v.api('GET', '/api/bootstrap')).body;
const job = async (title) => (await boot()).ultra.jobs.find((j) => j.title === title);
const over = (title) => until(async () => ((await job(title))?.state === 'done' ? job(title) : null), 12_000).catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await job(title))}`));
const need = (title, kind) => until(async () => (await job(title))?.needs.find((n) => n.kind === kind), 12_000).catch(async () => assert.fail(`no ${kind}: ${JSON.stringify(await job(title))}`));
const answer = (n, option) => v.api('POST', '/api/questions/answer', { session: 'ultra', id: n.id, option });
const say = (text) => v.api('POST', '/api/say', { text });
const told = async (re) => (await boot()).transcript.some((e) => re.test(e.text));

before(async () => {
  v = await startVicar(world, { brain: true, ultraTimes });
  await v.signIn();
  await v.api('PUT', '/api/settings', { orchestrator: { agent: 'claude', ultra: true, tidyHours: 0 }, sessions: { agent: 'claude' } });
});
after(async () => {
  await v.stop();
  await cleanUp(world);
});

test('checked work is merged and pushed without a question', async () => {
  const { root, there } = repo('plain');
  play.worker = async ({ put: write }) => write('a.txt', 'a\n');
  conduct('Plain', root);
  await say('go');
  const j = await over('Plain');
  assert.equal(j.pushed, 'origin/main');
  assert.equal(there(), git(root, 'rev-parse', 'HEAD'));
  assert.equal(there(), j.merged.commit);
  assert.ok(await told(/Merged into main · Pushed to origin\/main/));
});

test('"do not push" and "do not merge" hold', async () => {
  const { root, there } = repo('held');
  const old = there();
  play.worker = async ({ put: write }) => write('a.txt', 'a\n');
  conduct('Held', root);
  await say('go, but do not push it');
  const j = await over('Held');
  assert.equal(j.pushed, null);
  assert.equal(there(), old);
  assert.notEqual(git(root, 'rev-parse', 'HEAD'), old, 'merged all the same');
  conduct('Kept', root, { merge: false });
  play.worker = async ({ put: write }) => write('b.txt', 'b\n');
  await say('go');
  await answer(await need('Kept', 'merge'), 1);
  await over('Kept');
  assert.equal(fs.existsSync(path.join(root, 'b.txt')), false);
});

test('something private: neither merged nor pushed, also when a later commit takes it out again', async () => {
  const { root, there } = repo('leaky');
  const old = there();
  const secret = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
  play.worker = async ({ t }) => {
    commit(t.meta.cwd, 'a.txt', `${secret}\n`);
    commit(t.meta.cwd, 'a.txt', 'a\n');
  };
  conduct('Leaky', root);
  await say('go and merge it');
  const n = await need('Leaky', 'private');
  assert.match(n.detail, /credentials: ghp_… \(a\.txt, /);
  assert.doesNotMatch(n.detail, /A1b2/, 'not repeated in full');
  assert.deepEqual([there(), git(root, 'rev-parse', 'HEAD')], [old, old]);
  await answer(n, 0); // merge it, but do not push
  const j = await over('Leaky');
  assert.deepEqual([j.pushed, there()], [null, old]);
});

test('your own unchecked commits do not go along without your yes; a yes is enough', async () => {
  const { root, there } = repo('yours');
  const old = there();
  commit(root, 'yours.txt', 'yours\n', 'my own commit');
  play.worker = async ({ put: write }) => write('a.txt', 'a\n');
  conduct('Yours', root);
  await say('go');
  const n = await need('Yours', 'push');
  assert.match(n.detail, /did not check[\s\S]*my own commit/);
  assert.equal(there(), old);
  await answer(n, 0);
  assert.equal((await over('Yours')).pushed, 'origin/main');
  assert.equal(there(), git(root, 'rev-parse', 'HEAD'));
});

test('a push that would deploy asks when you want no deployment; new commits on the server are brought in first', async () => {
  const { root, server, there } = repo('pipeline', { deploy: true });
  commit(root, '.github/workflows/site.yml', 'on:\n  push:\n    branches: [main]\njobs:\n  x:\n    steps:\n      - run: npm run deploy\n');
  git(root, 'push', '-q', 'origin', 'main');
  // Somebody else pushed meanwhile.
  const other = path.join(dir, 'other-clone');
  execFileSync('git', ['clone', '-q', server, other], { stdio: 'ignore' });
  commit(other, 'theirs.txt', 'theirs\n');
  git(other, 'push', '-q', 'origin', 'main');
  const theirs = there();
  play.worker = async ({ text, t, put: write }) => (/got new commits/.test(text) ? git(t.meta.cwd, 'merge', '-q', '--no-edit', 'origin/main') : write('a.txt', 'a\n'));
  conduct('Pipeline', root);
  await say('go, but do not deploy it');
  const n = await need('Pipeline', 'push');
  assert.match(n.detail, /deployment: \.github\/workflows\/site\.yml/);
  assert.equal(there(), theirs);
  assert.equal(fs.existsSync(path.join(root, 'theirs.txt')), true);
  await answer(n, 1); // leave it
  assert.equal((await over('Pipeline')).pushed, null);
  assert.equal(there(), theirs);
});

test('a push the server refuses is a question, not an error that gets lost', async () => {
  const { root, server, there } = repo('protected');
  const hook = path.join(server, 'hooks/pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\necho protected branch\nexit 1\n', { mode: 0o755 });
  play.worker = async ({ put: write }) => write('a.txt', 'a\n');
  conduct('Protected', root);
  await say('go');
  const n = await need('Protected', 'push');
  assert.match(n.detail, /protected branch/);
  fs.rmSync(hook);
  await answer(n, 0);
  assert.equal((await over('Protected')).pushed, 'origin/main');
  assert.equal(there(), git(root, 'rev-parse', 'HEAD'));
});

test('"commit and push it" runs at once in a known project, and only as far as it is clean', async () => {
  const { root, there } = repo('spoken');
  const known = await world.thread({ cwd: root, title: 'Known' });
  await until(async () => JSON.stringify((await boot()).fleet).includes(known));
  const results = [];
  play.orchestrator = async ({ text, tool }) => /User: /.test(text) && results.push(await tool('run_command', { folder: root, command: 'git add -A && git commit -m "All of it" && git push' }));
  put(root, 'a.txt', 'a\n');
  await say('commit and push it');
  await until(() => results.length === 1);
  assert.match(results[0].text, /Pushed main to origin/);
  assert.equal(there(), git(root, 'rev-parse', 'HEAD'));
  const old = there();
  put(root, 'b.txt', `mail someone${'@'}somewhere-real.org\n`);
  await say('commit and push it');
  await until(() => results.length === 2);
  assert.match(results[1].text, /Not pushed: something in the commits looks private[\s\S]*e-mail address/);
  assert.equal(there(), old);
});

test('while an agent works the orchestrator looks whether it is on the right way', async () => {
  const { root } = repo('course');
  let release;
  play.worker = async ({ t, put: write }) => {
    t.item({ id: 'x1', type: 'text', text: 'I rewrite everything.' });
    await new Promise((r) => (release = r));
    write('a.txt', 'a\n');
  };
  conduct('Course', root);
  await say('go');
  // About this agent: on a busy machine one of an earlier job was looked at, too.
  const text = await until(() => seen.find((s) => /The agent of "Course a"[\s\S]*Is it on the right way/.test(s)), 8000);
  assert.match(text, /> - I rewrite everything\./);
  release();
  await over('Course');
});

test('what is said about a merge or a push', () => {
  for (const t of ['push it', 'bitte pushen', 'Mach das fertig und push es', 'kannst du das pushen?', 'can you please push it?', 'push ohne nachzufragen', 'commit and push']) assert.equal(wantsPush(t), true, t);
  for (const t of ['do not push', 'nicht pushen', 'noch nicht pushen', 'did you push it?', 'hast du gepusht?', 'fix it', '', undefined]) assert.equal(wantsPush(t), false, String(t));
  assert.deepEqual(forbidden('fix it and merge it, but do not push'), { merge: false, push: true });
  assert.deepEqual(forbidden('mach das, aber nicht mergen'), { merge: true, push: false });
  assert.deepEqual(forbidden('push without asking me'), { merge: false, push: false });
});

test('which git commands are everyday work, and only with Ultra on and in a turn of yours', () => {
  const git1 = (c) => routineGit(c, { cwd: '/srv/shop' });
  assert.deepEqual(git1('git add -A && git commit -m "a b" && git push -u origin main'), { before: "'git' 'add' '-A' && 'git' 'commit' '-m' 'a b'", push: { remote: 'origin', branch: 'main' }, merge: false, only: true });
  assert.equal(git1('npm test && git push').only, false, 'a script of the project is no git');
  assert.equal(git1('git merge --no-ff feature').merge, true);
  for (const c of ['git push -f', 'git push --force-with-lease', 'git push origin a:b', 'git push https://x.example/y', 'git reset --hard', 'git branch -D x', 'git push; rm x', 'cd web && git push', 'rm -rf x && git push', 'npm run deploy', 'git push --mirror']) assert.equal(git1(c), null, c);
  const routine = () => true;
  assert.equal(decide('run_command', {}, { kind: 'user', ultra: true, routine }), null);
  assert.equal(decide('run_command', {}, { kind: 'user', ultra: true, routine: () => false }), 'confirm');
  assert.equal(decide('run_command', {}, { kind: 'user', ultra: false, routine }), 'confirm');
  assert.equal(decide('run_command', {}, { kind: 'event', ultra: true, routine }), 'confirm');
  assert.equal(decide('interrupt_thread', {}, { kind: 'user', ultra: true }), null);
  assert.equal(decide('delete_thread', {}, { kind: 'user', ultra: true, routine }), 'confirm');
});

test('what looks private, and what does not', () => {
  const kinds = (text, o) => findPrivate(text, o).map((f) => f.kind);
  // Put together here, so that this file is not a finding itself.
  const mail = ['jo', 'firm.org'].join('@');
  const home = ['', 'home', 'marlene'].join('/');
  for (const [text, kind] of [[`"token": "${'q8Zt1Lr5Vw9Xc3Nb7Mk'}"`, 'credential'], [`postgres://shop:${'h7Gq2Lp9'}@db/x`, 'credential'], [mail, 'email'], [`http://${[10, 20, 30, 40].join('.')}:80`, 'address'], [`${home}/shop`, 'path'], [`cd ${['', 'root', 'shop'].join('/')}`, 'path']]) assert.deepEqual(kinds(text), [kind], text);
  for (const text of ['password = readPassword(input)', "token: 'your-token-goes-here-1'", 'me@example.com', 'git@github.com:a/b.git', 'icon@2x.png', '192.168.0.10', '/home/me/shop', '1.10.2.3', 'https://example.com/a@b', '1@users.noreply.github.com']) assert.deepEqual(kinds(text), [], text);
  assert.deepEqual(kinds('on box-17.lan, 192.168.0.9', { here: { hosts: ['box-17.lan'], ips: ['192.168.0.4'] } }).sort(), ['address', 'host'], 'its own name and net');
  assert.deepEqual(kinds(`${mail} ${home}/x`, { open: false }), [], 'in a private repository only credentials');
  const [c] = readLog('M\x1fh\x1fa\x1fb\x1fmsg\x1f\ndiff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+++ b/fake\ndiff --cc y\n+++ b/y\n@@@ -1 -1 +1 @@@\n +one side\n++both\n', 'M');
  assert.deepEqual(c.lines, [{ file: 'x', text: '++ b/fake' }, { file: 'y', text: 'one side' }, { file: 'y', text: 'both' }]);
});

test('a pipeline that cannot be read whole counts as one that deploys', async () => {
  const { root } = repo('long-flow');
  commit(root, '.github/workflows/long.yml', `on: push\njobs:\n${'#\n'.repeat(31_000)}  a:\n    steps:\n      - run: npm test\n`);
  commit(root, '.github/workflows/test.yml', 'on: push\njobs:\n  a:\n    steps:\n      - run: npm test\n');
  const machine = { exec: async (script) => execFileSync('sh', ['-c', script], { encoding: 'utf8' }) };
  const p = await preparePush(machine, root);
  assert.deepEqual([p.state, p.fresh, p.deploys], ['ready', true, ['.github/workflows/long.yml']]);
});

test('a pipeline counts only when this push starts it and it puts something online', () => {
  const f = '.github/workflows/x.yml';
  const run = 'jobs:\n  a:\n    steps:\n      - run: npm run deploy\n';
  assert.equal(deploysOnPush(f, `on: push\n${run}`, 'main'), true);
  assert.equal(deploysOnPush(f, `on:\n  push:\n    branches:\n      - main\n${run}`, 'main'), true);
  assert.equal(deploysOnPush(f, `on:\n  push:\n    branches: [release]\n${run}`, 'main'), false);
  assert.equal(deploysOnPush(f, `on:\n  push:\n    tags: ['v*']\n${run}`, 'main'), false);
  assert.equal(deploysOnPush(f, `on: workflow_dispatch\n${run}`, 'main'), false);
  assert.equal(deploysOnPush(f, 'on: push\njobs:\n  a:\n    steps:\n      - run: npm test # no deploy\n', 'main'), false);
});

test('files that hold secrets, binaries and strangers’ addresses are found in real commits', async () => {
  const { root } = repo('scan');
  put(root, '.env', 'A=1\n');
  put(root, 'logo.bin', Buffer.from([0, 1, 2, 0]));
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'x', `--author=X <x${'@'}real-mail.org>`);
  const p = await preparePush(machine, root);
  assert.equal(p.state, 'ready');
  assert.match(p.findings.join('\n'), /real-mail\.org[\s\S]*\.env/);
  assert.doesNotMatch(p.findings.join('\n'), /test@example/);
  assert.match(p.unread.join(), /logo\.bin/);
  assert.equal(p.unchecked.length, 1);
});

// --- finished sessions -------------------------------------------------------------------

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
  const jobs = { tidySince: old, touched: {}, off: new Set(), items: [], open: () => [], madeFor: () => null, closed: {} };
  const ultra = { enabled: true, jobs, tasks: { items: [] }, watched: () => false, settings: { get: () => ({ orchestrator: { tidyHours: 24 } }) }, worktrees: { of: () => null }, fleet: { locate: (id) => ({ machine: m, thread: threads.get(id) }) } };
  const tidy = new Tidy({ ultra, wait: 1000 });
  threads.set('t', { id: 't', ...rest });
  assert.equal(tidy.free('t'), true);
  const kept = (name, change, back) => {
    change();
    assert.equal(tidy.free('t'), false, name);
    back();
    assert.equal(tidy.free('t'), true, `${name}, over`);
  };
  kept('hands off', () => jobs.off.add('t'), () => jobs.off.clear());
  kept('open on a page', () => (ultra.watched = () => true), () => (ultra.watched = () => false));
  kept('you wrote there', () => (jobs.touched.t = now), () => delete jobs.touched.t);
  kept('planned', () => (tidy.planned = () => new Set(['t'])), () => (tidy.planned = () => new Set()));
  kept('not read', () => (threads.get('t').unread = true), () => (threads.get('t').unread = false));
  Object.assign(threads.get('t'), { unread: true, settled: true });
  assert.equal(tidy.free('t'), true, 'put aside: it needs no reading');
  Object.assign(threads.get('t'), { unread: false, settled: false });
  kept('its job is open', () => (jobs.open = () => [{ title: 'x', needs: [], items: [{ thread: 't', threads: [], state: 'working' }] }]), () => (jobs.open = () => []));
  kept('Ultra off', () => (ultra.enabled = false), () => (ultra.enabled = true));
  kept('began just now', () => (jobs.tidySince = now), () => (jobs.tidySince = old));

  // Stopped at a limit: it goes only when a job did its part with another agent, and nothing came since.
  const queue = [{ id: 'u', source: 'limit' }];
  Object.assign(threads.get('t'), { lastState: 'error', limitedUntil: now + 1e6, queue });
  assert.equal(tidy.free('t'), false);
  jobs.closed.t = { at: old + 1, stopped: false };
  assert.equal(tidy.free('t'), false, 'its part was left out');
  jobs.closed.t.done = true;
  assert.equal(tidy.free('t'), true);
  kept('a message of yours waits there', () => (threads.get('t').queue = [...queue, { id: 'v' }]), () => (threads.get('t').queue = queue));
  kept('it went on after the job', () => (jobs.closed.t.at = old - 1), () => (jobs.closed.t.at = old + 1));
  const { call } = m;
  m.call = async () => ({ items: [{ type: 'text', text: 'Shall I do the rest?' }] });
  const asked = async () => (await tidy.said('t')).questions;
  assert.deepEqual(await asked(), ['Shall I do the rest?'], 'stopped, with its part done by another agent: that answers nothing');
  Object.assign(threads.get('t'), { lastState: 'done', limitedUntil: null, queue: [] });
  assert.deepEqual(await asked(), ['Shall I do the rest?'], 'nor does the job being done');
  m.call = call;
  jobs.closed = {};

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
  const tidy = new Tidy({ ultra: { fleet: { locate: () => ({ machine: { call: async (_, p) => page(p) }, thread: { id: 't' } }) } } });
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
  for (const more of [{ source: 'orchestrator' }, { source: 'limit' }, { source: 'restart' }]) assert.deepEqual(await asks(you, says('Which one?'), end, { ...you, ...more }, says('Fixed.'), end), ['Which one?'], more.source);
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
  const tidy = new Tidy({ ultra: { worktrees: { of: () => copy, look: async () => null }, fleet: { locate: () => ({ machine, thread: t }) } } });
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
  const tidy = new Tidy({ ultra: { worktrees, fleet: { locate: () => ({ machine, thread: t }) } } });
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
  const tidy = new Tidy({ ultra: { worktrees: { of: () => null }, fleet: { locate: () => ({ machine: m, thread: t }) } } });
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

test('finished sessions go by themselves after a while, said in the conversation; the others stay', async () => {
  const { root } = repo('sessions');
  play.worker = async ({ text, put: write }) => /write/.test(text) && write('open.txt', 'x\n');
  play.orchestrator = undefined;
  const make = async (title, text, more = {}) => (await v.api('POST', '/api/threads', { machine: 'local', cwd: root, agent: 'claude', title, text, ...more })).body.thread;
  const [talk, off, copy, aside, question] = [await make('Only talk', 'hello'), await make('Leave me', 'hello'), await make('Unmerged', 'write', { worktree: true }), await make('Put aside', 'hello'), await make('Question', 'hello')];
  await v.api('POST', `/api/threads/${encodeURIComponent(off)}/ultra`, { off: true });
  for (const id of [talk, off, copy, aside, question]) {
    await until(() => world.get(id).summary().doneAt);
    if (id === aside) await world.host.call('thread.update', { thread: id.replace('local/', ''), settled: true });
    if (id === question) world.get(id).item({ id: 'q', type: 'text', text: 'Shall I do the rest?' });
    await world.host.call('thread.seen', { thread: id.replace('local/', '') });
    world.get(id).meta.updated = 0; // as if ten idle minutes had passed: its process ends
    world.host.closeIdle();
  }
  const has = (id) => world.host.threads.has(id.replace('local/', ''));
  // Never means never.
  await new Promise((r) => setTimeout(r, 2000));
  assert.equal(has(talk), true);
  await v.api('PUT', '/api/settings', { orchestrator: { tidyHours: 24 } });
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(has(talk), true, 'counts from when it was switched on');
  await until(() => !has(talk), 12_000);
  await until(() => told(/Tidied up: .*Only talk/));
  await until(() => !has(aside));
  assert.deepEqual([has(off), has(copy), has(question)], [true, true, true]);
  assert.equal(await told(/Tidied up: .*(?:Leave me|Unmerged|Question)/), false);
  await v.api('PUT', '/api/settings', { orchestrator: { tidyHours: 0 } });
});

test('a thread of yours that passed the check by itself, but ends with a question, stays and is named', async () => {
  const { root } = repo('asks');
  play.worker = async ({ text, t }) => {
    if (/^An independent check/.test(text)) {
      commit(t.meta.cwd, 'fixed.txt', 'x\n');
      return void t.item({ id: 'fixed', type: 'text', text: 'Fixed.' });
    }
    const name = /Make (\S+)/.exec(text)[1];
    commit(t.meta.cwd, `${name}.txt`, 'x\n');
    t.item({ id: 'end', type: 'text', text: name !== 'plain' ? 'Done. Shall I also migrate the old data?' : 'Done.' });
  };
  const make = async (title) => {
    const id = (await v.api('POST', '/api/threads', { machine: 'local', cwd: root, agent: 'claude', title, text: `Make ${title}` })).body.thread;
    await until(() => world.get(id).summary().doneAt);
    await over(title); // adopted, checked and done, without a job of the orchestrator's
    assert.equal((await job(title)).source, 'thread');
    return id;
  };
  const [asking, plain] = [await make('asking'), await make('plain')];
  // Its check finds something, and Vicar sends it back: "Fixed." is its last answer then.
  const { reviewer } = play;
  let found = 0;
  play.reviewer = (o) => (found++ ? reviewer(o) : reviewer({ ...o, tool: (name, args) => o.tool(name, { ...args, problems: ['returned.txt:1 is wrong'] }) }));
  const returned = await make('returned');
  play.reviewer = reviewer;
  assert.equal([...world.get(returned).items.values()].findLast((i) => i.type === 'text').text, 'Fixed.');
  const has = (id) => world.host.threads.has(id.replace('local/', ''));

  const use = async (name, args) => {
    let out;
    play.orchestrator = async ({ text, tool }) => void (/User: tidy/.test(text) && (out = await tool(name, args)));
    await say('tidy');
    return (await until(() => out)).text;
  };
  const list = await use('check_threads', {});
  const part = (id) => list.split('\n\n').find((p) => p.includes(`- ${id} |`));
  assert.match(part(asking), /^Need something[\s\S]*asks the user something/);
  assert.match(part(returned), /asks the user something: “Shall I also migrate the old data\?”/);
  assert.match(part(plain), /^Finished/);
  assert.match(await use('delete_finished', { threads: [asking, returned] }), /Nothing was deleted[\s\S]*asks the user something/);

  for (const id of [asking, returned, plain]) {
    await world.host.call('thread.seen', { thread: id.replace('local/', '') });
    await world.host.call('thread.update', { thread: id.replace('local/', ''), settled: true });
    world.get(id).meta.updated = 0;
    world.host.closeIdle();
  }
  await v.api('PUT', '/api/settings', { orchestrator: { tidyHours: 24 } });
  await until(() => !has(plain), 12_000);
  await new Promise((r) => setTimeout(r, 1000)); // some more rounds
  assert.deepEqual([has(asking), has(returned)], [true, true]);
  await v.api('PUT', '/api/settings', { orchestrator: { tidyHours: 0 } });
  play.orchestrator = undefined;
});
