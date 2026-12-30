// What an agent's work changed, read from git, and the merge of exactly that.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = fs.realpathSync(tempDir());
Object.assign(process.env, { VICAR_DATA_DIR: path.join(dir, 'data'), VICAR_LOG_LEVEL: 'error', GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null' });
fs.writeFileSync(path.join(dir, 'gitconfig'), '[user]\nname = Test\nemail = test@example.com\n');
const { readWork, sameStamp, snapshot } = await import('../src/fleet/changes.js');
const { parseActions, parseDeploy, suggestChecks } = await import('../src/fleet/actions.js');
const { Worktrees } = await import('../src/fleet/worktrees.js');
const { LocalTransport } = await import('../src/fleet/transports.js');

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
  const facts = await readWork(machine, root, now, [base]);
  assert.deepEqual(facts.files.map((f) => `${f.state} ${f.path}`).sort(), ['changed src/a.js', 'deleted test/a.test.js', 'new new.js', 'new test/b.test.js']);
  assert.match(facts.diff, /\+two/);
  assert.equal(facts.base, base);
  assert.deepEqual(facts.files.find((f) => f.path === 'src/a.js'), { path: 'src/a.js', state: 'changed', add: 1, del: 1 });
  // Not known where it began: only what is not committed.
  assert.equal((await readWork(machine, root, now, ['gone'])).files.length, 3);
  const plain = path.join(dir, 'plain');
  fs.mkdirSync(plain);
  assert.equal(await snapshot(machine, plain), null);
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

test('a deployment that cannot be understood is unclear, and "deploy": false counts whatever else is wrong', () => {
  const WAY = { name: 'Deploy', command: './deploy.sh', deploy: true };
  const act = (...actions) => JSON.stringify({ actions });
  for (const text of [
    null, '', '{', '[]', 'null', '"x"', '{"actions": {}}', '{"actions": null}', '{"deploy": "false"}', '{"deploy": null}', '{"deploy": true}', '{"Deploy": false}',
    act(null), act({ name: 'x' }), act({ ...WAY, deploy: 'true' }), act({ ...WAY, deploy: 1 }), act({ ...WAY, health: 5 }), act({ ...WAY, health: '' }), act({ name: 'a', command: 'b', health: 'c' }), act({ name: 'a', command: 'b', Deploy: true }), act(WAY, { name: 'Tests' }), act(WAY, WAY), act({ ...WAY, command: 'a\u202eb' }),
  ]) {
    const w = parseDeploy(text);
    assert.deepEqual([w.ways, w.none, typeof w.unclear], [[], false, 'string'], String(text));
  }
  for (const text of ['{"deploy": false}', '{"deploy": false, "actions": 5}', JSON.stringify({ deploy: false, actions: [null, WAY] })]) assert.deepEqual(parseDeploy(text), { none: true, ways: [], unclear: null }, text);
  for (const text of [undefined, '{}', act({ name: 'Tests', command: 'x', check: true })]) assert.deepEqual(parseDeploy(text), { none: false, ways: [], unclear: null }, text);
  assert.deepEqual(parseDeploy(act({ ...WAY, health: 'curl x' })).ways, [{ command: './deploy.sh', health: 'curl x' }]);
  // It never runs as a check or in every new copy.
  assert.deepEqual(parseActions(act({ ...WAY, check: true, onCopy: true })), [{ ...WAY, onCopy: false }]);
});
