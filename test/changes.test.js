// What git says about a session's folder, with a real repository.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';
import { parseStatus, readChanges, readCommit } from '../src/fleet/changes.js';
import { LocalTransport } from '../src/fleet/transports.js';
import { splitDiff } from '../web/js/git-diff.js';

const transport = new LocalTransport();
const local = { def: { kind: 'local' }, exec: (script, { input, timeoutMs } = {}) => transport.exec(script, timeoutMs, input) };
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
Object.assign(process.env, env);

function repo(t) {
  const dir = tempDir('vicar-git-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  return { dir, git, write: (name, text) => (fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }), fs.writeFileSync(path.join(dir, name), text)) };
}

test('changed, new, renamed and deleted files, and what the last commits did', async (t) => {
  const { dir, git, write } = repo(t);
  write('a.txt', 'one\ntwo\nthree\n');
  write('old name.txt', 'some words\nthat stay\nas they are\n');
  write('gone.txt', 'bye\n');
  git('add', '.');
  git('commit', '-qm', 'First commit');
  write('a.txt', 'one\n2\nthree\n');
  write('sub/nëw file.txt', '-- not a header\n++ neither\n');
  git('mv', 'old name.txt', 'new name.txt');
  fs.rmSync(path.join(dir, 'gone.txt'));
  const c = await readChanges(local, path.join(dir, 'sub'));
  assert.equal(fs.realpathSync(c.root), fs.realpathSync(dir));
  assert.equal(c.branch, 'main');
  assert.equal(c.truncated, false);
  assert.deepEqual(c.commits.map((k) => k.subject), ['First commit']);
  assert.deepEqual(Object.fromEntries(c.files.map((f) => [f.path, f.state])), { 'a.txt': 'changed', 'new name.txt': 'renamed', 'gone.txt': 'deleted', 'sub/': 'new' });
  const files = Object.fromEntries(splitDiff(c.diff).map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(files).sort(), ['a.txt', 'gone.txt', 'new name.txt', 'sub/nëw file.txt']);
  assert.deepEqual([files['a.txt'].add, files['a.txt'].del], [1, 1]);
  assert.equal(files['new name.txt'].from, 'old name.txt');
  assert.deepEqual(files['sub/nëw file.txt'].lines.slice(1).map((l) => l.op + l.text), ['+-- not a header', '+++ neither']);
  assert.match((await readCommit(local, dir, c.commits[0].hash)).diff, /\+two/);
  await assert.rejects(readCommit(local, dir, '--output=/tmp/x'), /Not a commit/);
});

test('before the first commit, outside a repository, and without the folder', async (t) => {
  const { dir, write } = repo(t);
  write('first.txt', 'hi\n');
  const c = await readChanges(local, dir);
  assert.deepEqual([c.branch, c.commits, splitDiff(c.diff).map((f) => f.path)], ['main', [], ['first.txt']]);
  const plain = tempDir();
  t.after(() => fs.rmSync(plain, { recursive: true }));
  await assert.rejects(readChanges(local, plain), /not in a git repository/);
  await assert.rejects(readChanges(local, path.join(plain, "it's gone; exit 0")), /is not there/);
  await assert.rejects(readChanges(local, null), /does not know the folder/);
});

test("nothing the project's git config names is run", async (t) => {
  const { dir, git, write } = repo(t);
  write('a.txt', 'one\n');
  write('.gitattributes', '*.txt diff=evil\n');
  git('add', '.');
  git('commit', '-qm', 'x');
  write('a.txt', 'two\n');
  const proof = path.join(dir, 'ran');
  for (const key of ['diff.external', 'diff.evil.command', 'diff.evil.textconv', 'core.fsmonitor', 'core.pager']) git('config', key, `touch ${proof};`);
  assert.match((await readChanges(local, dir)).diff, /\+two/);
  assert.equal(fs.existsSync(proof), false);
});

test('a huge diff is cut; over SSH it is the same command', async (t) => {
  const { dir, write } = repo(t);
  write('big.txt', 'x'.repeat(99).concat('\n').repeat(6000));
  const exec = (cmd) => new Promise((resolve, reject) => execFile('sh', ['-c', cmd], { env, maxBuffer: 8 << 20 }, (err, out) => (err ? reject(err) : resolve(out))));
  const c = await readChanges({ def: { kind: 'ssh' }, exec }, dir);
  assert.equal(c.truncated, true);
  assert.ok(c.diff.length <= 400_001);
  assert.ok(splitDiff(c.diff)[0].add > 3000);
  const missing = () => Promise.reject(Object.assign(new Error('Remote command exited with 3'), { exitCode: 3 }));
  await assert.rejects(readChanges({ def: { kind: 'ssh' }, exec: missing }, '~/shop'), /~\/shop is not there/);
});

test('status: branch, ahead and behind, names with arrows', () => {
  assert.deepEqual(parseStatus('## work...origin/work [ahead 2, behind 1]\0 M a -> b\0UU c\0'), {
    branch: 'work', ahead: 2, behind: 1, files: [{ state: 'changed', path: 'a -> b' }, { state: 'conflict', path: 'c' }],
  });
});
