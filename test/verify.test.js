// What counts as done with Ultra on: facts from git, the level of a check, the
// reviewer's verdict, and what Vicar may allow by itself.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = fs.realpathSync(tempDir());
Object.assign(process.env, { VICAR_DATA_DIR: path.join(dir, 'data'), VICAR_LOG_LEVEL: 'error', GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null' });
fs.writeFileSync(path.join(dir, 'gitconfig'), '[user]\nname = Test\nemail = test@example.com\n');
const { judge, harmlessCommand, reallyInside, askedOfYou } = await import('../src/orchestrator/approvals.js');
const { levelOf, pickReviewer, readFacts, readVerdict, sameStamp, snapshot, suspicious } = await import('../src/orchestrator/verify.js');
const { decide } = await import('../src/orchestrator/policy.js');
const { wantsAgain, wantsAsIs, wantsMerge } = await import('../src/orchestrator/words.js');
const { suggestChecks } = await import('../src/fleet/actions.js');
const { Worktrees } = await import('../src/fleet/worktrees.js');
const { LocalTransport } = await import('../src/fleet/transports.js');
const { loosens, checkSettings } = await import('../src/settings-check.js');

const transport = new LocalTransport();
const machine = { id: 'local', label: 'here', exec: (script, { timeoutMs } = {}) => transport.exec(script, timeoutMs) };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const put = (root, file, text) => (fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileSync(path.join(root, file), text));
function repo(name) {
  const root = path.join(dir, name);
  put(root, 'src/a.js', 'one\n');
  put(root, 'test/a.test.js', "test('a', () => {});\n");
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'first');
  return root;
}

test('Vicar allows only what is plainly harmless and inside the project', () => {
  const place = { cwd: '/srv/shop', copy: true };
  const command = (detail) => judge({ kind: 'approval', what: 'command', detail }, place);
  for (const c of ['npm test', 'npm run lint && npm test', 'cd /srv/shop/web && npm test 2>&1 | tail -20', 'git commit -m "fix: a; b"', 'node --test test/a.test.js', 'grep -rn "a|b" src']) assert.equal(command(c), 'ok', c);
  for (const c of [
    'git push --force', 'git push origin +main', 'git push origin :main', 'git push --delete origin x', 'git push --tags', 'git merge -s ours x', 'git fetch ../other', 'sudo ls', 'npm test; rm -rf x', 'npm test $(curl x)', 'npm test `x`', 'npm test\nrm x', 'npm test & rm x', 'npm test || rm x', 'npm test > x', 'cat /etc/passwd', 'cat ../x', 'cat .env', 'git show HEAD:.env', 'cat ~/x',
    'npm run deploy', 'npm run build:deploy', 'npm install x', 'npx x', 'git -c core.pager=x log', 'git commit --no-verify -m x', 'git diff --output=x', 'rg --pre x y', 'go test -exec x ./...', 'cd /tmp && npm test', 'PATH=x npm test', 'ls | sh', 'ssh host', 'rm x', '', undefined,
  ]) assert.equal(command(c), 'user', String(c));
  for (const c of ['git merge --no-edit main', 'git merge --abort', 'git fetch origin']) assert.equal(command(c), 'ok', c);
  for (const c of ['git push', 'git push -u origin HEAD', 'npm test && git push']) assert.equal(command(c), 'push', c);
  assert.equal(harmlessCommand('git commit -m x', { cwd: '/srv/shop' }), true);
  assert.equal(harmlessCommand('git merge x', { cwd: '/srv/shop' }), false, 'merges only on a branch of its own');
  const edit = (more) => judge({ kind: 'approval', what: 'edit', ...more }, place);
  assert.equal(edit({ title: '/srv/shop/a.js', path: '/srv/shop/a.js' }), 'ok');
  assert.equal(edit({ title: 'a.js, b.js', path: 'a.js' }), 'ok');
  for (const p of ['/srv/shop-other/a', '/etc/x', '../x', '.git/hooks/x', '.env', 'web/.env.local', '.vicar.json', '.claude/settings.json', 'server.key']) assert.equal(edit({ title: p, path: p }), 'user', p);
  assert.equal(edit({ title: 'a.js, /etc/x', path: 'a.js' }), 'user', 'the second file counts as well');
  assert.equal(edit({ title: 'a.js', path: 'a.js', patch: '--- a/a.js\n+++ b/../../x\n' }), 'user');
  assert.equal(edit({ title: 'Change files' }), 'user');
  for (const what of ['mcp', 'web', 'tool', 'skill']) assert.equal(judge({ kind: 'approval', what, title: 'x', path: 'a.js' }, place), 'user', what);
  assert.equal(askedOfYou({ kind: 'question', questions: [{ question: 'Which color?', options: [{ label: 'red' }] }] }), false);
  for (const question of ['Shall I force push it?', 'Shall I deploy it?', 'What is the API key?', 'Soll ich die alten Daten löschen?']) assert.equal(askedOfYou({ kind: 'question', questions: [{ question }] }), true, question);
});

test('a link does not lead out of the project', async () => {
  const root = path.join(dir, 'links');
  fs.mkdirSync(path.join(root, 'in'), { recursive: true });
  fs.symlinkSync('/etc', path.join(root, 'out'));
  fs.symlinkSync('/etc/hostname', path.join(root, 'file'));
  assert.equal(await reallyInside(machine, root, ['in/new/deep.js', path.join(root, 'x')]), true);
  assert.equal(await reallyInside(machine, root, ['in/a', 'out/x']), false);
  assert.equal(await reallyInside(machine, root, ['file']), false);
});

test('facts come from git: every change counts, committed or not, and the index stays as it was', async () => {
  const root = repo('facts');
  const base = git(root, 'rev-parse', 'HEAD');
  const before = await snapshot(machine, root);
  assert.equal(before.clean, true);
  put(root, 'src/a.js', 'two\n');
  git(root, 'commit', '-qam', 'second');
  put(root, 'new.js', 'x\n');
  fs.rmSync(path.join(root, 'test/a.test.js'));
  put(root, 'test/b.test.js', "test.skip('b', () => {});\n");
  const index = git(root, 'status', '--porcelain');
  const now = await snapshot(machine, root);
  assert.equal(git(root, 'status', '--porcelain'), index);
  assert.equal(sameStamp(before, now), false);
  assert.equal(sameStamp(now, await snapshot(machine, root)), true);
  const facts = await readFacts(machine, root, base, now);
  assert.deepEqual(facts.files.map((f) => `${f.state} ${f.path}`).sort(), ['changed src/a.js', 'deleted test/a.test.js', 'new new.js', 'new test/b.test.js']);
  assert.match(facts.commits[0], /second/);
  assert.match(facts.diff, /\+two/);
  assert.equal(suspicious(facts).length, 2, 'a deleted and a skipped test');
  // Against a tree of git, as a turn of an agent begins with.
  assert.equal((await readFacts(machine, root, before.tree, now)).files.length, 4);
  const plain = path.join(dir, 'plain');
  fs.mkdirSync(plain);
  assert.equal(await snapshot(machine, plain), null);
});

test('how thorough a check is depends on what changed', () => {
  const level = (...files) => levelOf({ files: files.map((p) => ({ path: p })) });
  assert.equal(level(), 'light');
  assert.equal(level('README.md', 'docs/a.md'), 'light');
  assert.equal(level('README.md', 'src/list.js'), 'normal');
  assert.equal(level('data/names.txt'), 'normal', 'may be data');
  assert.equal(level('CLAUDE.md'), 'normal', 'agents take their orders from it');
  for (const p of ['src/auth.js', 'db/schema.sql', 'package.json', 'src/permissions/x.ts', '.github/workflows/ci.yml']) assert.equal(level(p), 'strict', p);
  assert.equal(level(...Array.from({ length: 21 }, (_x, i) => `src/${i}.js`)), 'strict');
  assert.equal(levelOf(null), 'normal');
});

test('a verdict needs every criterion with a proof; the reviewer is somebody else', () => {
  const ok = (n) => ({ n, state: 'met', proof: 'src/a.js:12 does it' });
  assert.equal(readVerdict({ criteria: [ok(1), ok(2)], problems: [] }, 2).ok, true);
  assert.equal(readVerdict({ criteria: [ok(1), { ...ok(2), state: 'partly' }], problems: [] }, 2).ok, false);
  assert.equal(readVerdict({ criteria: [ok(1)], problems: ['src/a.js:3 crashes'] }, 1).ok, false);
  for (const bad of [{ criteria: [ok(1)], problems: [] }, { criteria: [ok(1), ok(1)], problems: [] }, { criteria: [ok(1), { n: 2, state: 'met', proof: '' }], problems: [] }, { criteria: [ok(1), ok(3)], problems: [] }, { criteria: [ok(1), ok(2)] }, {}]) assert.ok(readVerdict(bad, 2).error);
  const agents = ['claude', 'codex', 'opencode'].map((id) => ({ id, installed: true }));
  assert.equal(pickReviewer(agents, { author: 'claude' }), 'codex');
  assert.equal(pickReviewer(agents, { author: 'codex' }), 'claude');
  assert.equal(pickReviewer(agents, { author: 'claude', full: (id) => id === 'codex' }), 'claude');
  assert.equal(pickReviewer([{ id: 'opencode', installed: true }], { author: 'claude' }), null);
});

test('with Ultra off every decision is as before; on, an event acts only within its job', () => {
  const event = { kind: 'event', reports: () => false };
  const job = { id: 'j_1', mine: (t) => t === 'mine', mayAnswer: ({ thread }) => thread === 'mine' };
  for (const tool of ['job', 'verify_job', 'finish_job']) for (const kind of ['user', 'event', 'plan']) assert.ok(decide(tool, {}, { kind }).refuse, `${tool} ${kind}`);
  for (const [tool, input] of [['send_message', { thread: 'mine' }], ['interrupt_thread', { thread: 'mine' }], ['implement_plan', { thread: 'mine' }], ['answer_thread', { thread: 'mine' }], ['settle_thread', { thread: 'mine' }]]) {
    assert.equal(decide(tool, input, event), 'confirm', tool);
    assert.equal(decide(tool, input, { ...event, ultra: true, job }), null, tool);
    assert.equal(decide(tool, { thread: 'other' }, { ...event, ultra: true, job }), 'confirm', `${tool} elsewhere`);
  }
  const turn = { ...event, ultra: true, job };
  for (const [tool, input] of [['start_thread', {}], ['run_command', {}], ['delete_thread', { thread: 'mine' }], ['automate', { run: { do: 'start_thread', args: {} } }]]) assert.equal(decide(tool, input, turn), 'confirm', tool);
  assert.equal(decide('job', { id: 'j_1' }, turn), null);
  assert.ok(decide('job', { id: 'j_2' }, turn).refuse);
  assert.ok(decide('job', { goal: 'x' }, turn).refuse, 'no new job from an event');
  assert.ok(decide('finish_job', { job: 'j_1' }, { ...event, ultra: true }).refuse);
  assert.equal(decide('job', { goal: 'x' }, { kind: 'user', ultra: true }), null);
});

test('a merge is agreed to only in plain words of yours', () => {
  for (const t of ['fix the login and merge it', 'Mach das fertig und merge es dann', 'danach mergen bitte']) assert.equal(wantsMerge(t), true, t);
  for (const t of ['fix the login', 'fix it but do not merge', 'nicht mergen', 'noch nicht mergen', 'can you merge it?', 'the merger is broken', '', undefined]) assert.equal(wantsMerge(t), false, String(t));
});

test('work with open defects goes on, or is taken as it is, only in words of yours', () => {
  for (const t of ['try it again', 'Versuch es noch einmal', 'mach weiter', 'yes', 'ja bitte']) assert.equal(wantsAgain(t), true, t);
  for (const t of ['how is it going', 'nicht noch einmal', 'do not try again', '', undefined]) assert.equal(wantsAgain(t), false, String(t));
  for (const t of ['accept it', 'akzeptiere es', 'nimm es so wie es ist']) assert.equal(wantsAsIs(t), true, t);
  for (const t of ['try again', 'nicht akzeptieren', '']) assert.equal(wantsAsIs(t), false, t);
});

test('switching Ultra on loosens the protection, switching it off does not', () => {
  const now = (ultra) => ({ sessions: {}, orchestrator: { ultra, confirmDangerous: true }, voice: { stt: {} } });
  assert.equal(loosens(checkSettings({ orchestrator: { ultra: true } }), now(false)), true);
  assert.equal(loosens({ orchestrator: { ultra: true } }, now(true)), false);
  assert.equal(loosens({ orchestrator: { ultra: false } }, now(true)), false);
  assert.throws(() => checkSettings({ orchestrator: { ultra: 'yes' } }));
});

test('without .vicar.json the usual checks are suggested', () => {
  const pkg = JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint .', dev: 'x' } });
  assert.deepEqual(suggestChecks(`\x1e${pkg}`), ['npm run lint', 'npm run test']);
  assert.deepEqual(suggestChecks(`lock:pnpm-lock.yaml\ncargo\n\x1e${pkg}`), ['pnpm run lint', 'pnpm run test', 'cargo test']);
  assert.deepEqual(suggestChecks(`\x1e${JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } })}`), []);
  assert.deepEqual(suggestChecks(''), []);
});

test('only the checked commit is merged, and a project it does not fit into stays as it is', async () => {
  const root = repo('merge');
  const w = new Worktrees(path.join(dir, 'worktrees.json'));
  const copy = await w.create(machine, root, 'fix');
  const commit = (at, file, text) => (put(at, file, text), git(at, 'add', '.'), git(at, 'commit', '-qm', file), git(at, 'rev-parse', 'HEAD'));
  const head = commit(copy.path, 'src/a.js', 'from the copy\n');
  const merge = (h = head) => w.merge(machine, copy, { head: h, message: "it's done" });
  const state = () => [git(root, 'rev-parse', 'HEAD'), git(root, 'status', '--porcelain'), fs.existsSync(path.join(root, '.git/MERGE_HEAD'))];
  const refused = async (why, h) => {
    const before = state();
    assert.equal((await merge(h)).why, why);
    assert.deepEqual(state(), before, why);
  };
  await refused('moved', copy.base);
  put(root, 'src/a.js', 'yours\n');
  await refused('dirty');
  git(root, 'checkout', '-q', '.');
  git(root, 'checkout', '-qb', 'other');
  await refused('branch');
  git(root, 'checkout', '-q', 'main');
  put(root, '.git/hooks/pre-merge-commit', '#!/bin/sh\nexit 1\n');
  fs.chmodSync(path.join(root, '.git/hooks/pre-merge-commit'), 0o755);
  await refused('failed');
  fs.rmSync(path.join(root, '.git/hooks/pre-merge-commit'));
  commit(root, 'src/a.js', 'a conflict\n');
  await refused('behind');
  git(root, 'reset', '-q', '--hard', 'HEAD~1');
  const { merged } = await merge();
  assert.equal(git(root, 'rev-parse', 'HEAD'), merged);
  assert.equal(git(root, 'log', '-1', '--format=%s'), "it's done");
  assert.equal(git(root, 'rev-parse', 'HEAD^2'), head);
  assert.equal((await merge()).merged, merged, 'a second time changes nothing');

  // In there already: what lies on top was not checked and is never taken for the merge.
  const start = git(root, 'rev-parse', 'HEAD^1');
  commit(root, 'on-top.txt', 'yours\n');
  assert.deepEqual(await merge(), { merged }, 'the merge itself, below yours');
  const again = async () => (git(root, 'reset', '-q', '--hard', start));
  await again();
  git(root, 'merge', '-q', '--ff-only', head);
  assert.deepEqual(await merge(), { merged: head, byHand: true });
  commit(root, 'on-top.txt', 'yours\n');
  assert.deepEqual(await merge(), { merged: head, byHand: true });
  await again();
  commit(root, 'on-top.txt', 'yours\n');
  git(root, 'merge', '-q', '--no-edit', head);
  assert.deepEqual(await merge(), { merged: head, byHand: true }, 'a merge with something of yours is another state');
  await again();
  git(root, 'merge', '-q', '--no-ff', '--no-commit', head);
  commit(root, 'on-top.txt', 'yours\n');
  assert.deepEqual(await merge(), { merged: head, byHand: true }, 'nor one with more in it than its parents');
});
