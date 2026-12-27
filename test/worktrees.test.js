// Copies of a project for one session, committing and discarding, and agents
// that work in the same checkout: with a real repository.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = fs.realpathSync(tempDir());
Object.assign(process.env, { VICAR_DATA_DIR: path.join(dir, 'data'), VICAR_LOG_LEVEL: 'error', GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null' });
fs.writeFileSync(path.join(dir, 'gitconfig'), '[user]\nname = Test\nemail = test@example.com\n');
const { Worktrees, worktreeNote } = await import('../src/fleet/worktrees.js');
const { commitChanges, discardFile, readChanges } = await import('../src/fleet/changes.js');
const { removeThread } = await import('../src/orchestrator/tools.js');
const { Overlap } = await import('../src/fleet/overlap.js');

const { LocalTransport } = await import('../src/fleet/transports.js');

const transport = new LocalTransport();
const local = { id: 'local', label: 'here', def: { kind: 'local' }, exec: (script, { input, timeoutMs } = {}) => transport.exec(script, timeoutMs, input) };
let n = 0;
function repo() {
  const root = path.join(dir, `my shop ${++n}`);
  fs.mkdirSync(path.join(root, 'web'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  const write = (name, text) => fs.writeFileSync(path.join(root, name), text);
  git('init', '-q', '-b', 'main');
  write('a.txt', 'one\n');
  write('web/b.txt', 'b\n');
  git('add', '.');
  git('commit', '-qm', 'first');
  return { root, git, write };
}

test('a copy has its own branch and the same folder in it, and goes without losing anything', async () => {
  const { root, git, write } = repo();
  const trees = new Worktrees();
  write('a.txt', 'not committed\n');
  const w = await trees.create(local, path.join(root, 'web'), 'fix');
  assert.deepEqual([w.root, w.path, w.cwd, w.branch, w.dirty], [root, `${root}-worktrees/fix`, `${root}-worktrees/fix/web`, 'vicar/fix', true]);
  assert.equal(fs.readFileSync(path.join(w.path, 'a.txt'), 'utf8'), 'one\n');
  const again = await trees.create(local, w.cwd, 'fix'); // from inside a copy, still next to the project
  assert.deepEqual([again.path, again.branch], [`${root}-worktrees/fix-2`, 'vicar/fix-2']);
  assert.equal(new Worktrees().of('local', `${w.path}/web`).branch, 'vicar/fix'); // kept over a restart
  assert.equal(trees.of('local', `${w.path}er`), null);
  assert.equal(trees.of('other', w.path), null);

  // Untouched: all gone.
  assert.deepEqual(await trees.look(local, trees.of('local', again.path)), { dirty: false, commits: 0 });
  assert.deepEqual(await trees.remove(local, trees.of('local', again.path)), { path: again.path, removed: true, branch: 'gone', name: 'vicar/fix-2' });
  assert.equal(git('branch', '--list', 'vicar/fix-2'), '');
  // Something not committed: it stays.
  const kept = trees.of('local', w.path);
  fs.writeFileSync(path.join(w.path, 'new.txt'), 'work');
  assert.deepEqual(await trees.look(local, kept), { dirty: true, commits: 0 });
  const no = await trees.remove(local, kept);
  assert.deepEqual([no.removed, fs.existsSync(path.join(w.path, 'new.txt'))], [false, true]);
  assert.match(worktreeNote(no), /stays/);
  // Committed: the folder goes, the branch stays.
  await commitChanges(local, w.path, { message: "it's in", seen: (await readChanges(local, w.path)).seen });
  assert.deepEqual(await trees.look(local, kept), { dirty: false, commits: 1 });
  assert.deepEqual((await trees.remove(local, kept)).branch, 'kept');
  assert.equal(git('log', '-1', '--format=%s', 'vicar/fix').trim(), "it's in");
  assert.equal(fs.existsSync(w.path), false);
  assert.equal(await trees.look(local, kept), null);
  assert.equal(git('status', '--porcelain').trim(), 'M a.txt'); // the project itself was left alone
});

test('no copy outside a repository or before the first commit', async () => {
  const trees = new Worktrees();
  await assert.rejects(trees.create(local, dir, 'x'), /not in a git repository/);
  const empty = path.join(dir, 'empty');
  fs.mkdirSync(empty);
  execFileSync('git', ['-C', empty, 'init', '-q']);
  await assert.rejects(trees.create(local, empty, 'x'), /at least one commit/);
});

test('deleting a thread takes its copy along, unless another thread works in it or you keep it', async () => {
  const copy = { path: '/w', branch: 'vicar/x' };
  const run = async (more = {}, others = []) => {
    const did = [];
    const threads = new Map([{ id: 'a', copy }, ...others].map((t) => [t.id, t]));
    const machine = { id: 'local', threads, call: async (method, p) => did.push([method, p.thread]) };
    const worktrees = { of: () => copy, remove: async () => (did.push('copy'), { removed: true }) };
    await removeThread({ worktrees, tasks: { closed: (id) => did.push(['tasks', id]) } }, { machine, thread: threads.get('a'), id: 'local/a', ...more });
    return did;
  };
  const gone = [['thread.delete', 'a'], ['tasks', 'local/a']];
  assert.deepEqual(await run(), [...gone, 'copy']);
  assert.deepEqual(await run({}, [{ id: 'b', copy }]), gone);
  assert.deepEqual(await run({ keepCopy: true }), gone);
});

test('committing takes what you saw, and nothing that came after', async () => {
  const { root, git, write } = repo();
  write('a.txt', 'two\n');
  write('new.txt', 'new\n');
  const { seen } = await readChanges(local, root);
  write('later.txt', 'the agent went on');
  await assert.rejects(commitChanges(local, root, { message: 'x', seen }), /changed there meanwhile/);
  const now = (await readChanges(local, root)).seen;
  await assert.rejects(commitChanges(local, root, { message: '  ', seen: now }), /few words/);
  fs.writeFileSync(path.join(root, '.git/hooks/pre-commit'), '#!/bin/sh\necho "lint failed"; exit 1\n', { mode: 0o755 });
  await assert.rejects(commitChanges(local, root, { message: 'x', seen: now }), /lint failed/);
  fs.rmSync(path.join(root, '.git/hooks/pre-commit'));
  await commitChanges(local, root, { message: '$(touch pwned) `id`', seen: (await readChanges(local, root)).seen });
  assert.equal(git('log', '-1', '--format=%s').trim(), '$(touch pwned) `id`');
  assert.equal(git('status', '--porcelain'), '');
});

test('a discarded file goes back to the last commit, and into the stash', async () => {
  const { root, git, write } = repo();
  write('a.txt', 'two\n');
  write('web/b.txt', 'changed\n');
  fs.mkdirSync(path.join(root, 'fresh'));
  write('fresh/*.txt', 'star\n');
  write('fresh/x.txt', 'x\n');
  const drop = async (file) => discardFile(local, path.join(root, 'web'), { path: file, seen: (await readChanges(local, root)).seen });
  await drop('a.txt');
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(fs.readFileSync(path.join(root, 'web/b.txt'), 'utf8'), 'changed\n');
  await drop('fresh/*.txt'); // a name, not a pattern
  assert.deepEqual(fs.readdirSync(path.join(root, 'fresh')), ['x.txt']);
  await assert.rejects(drop('fresh/../web/b.txt'), /no changes/);
  await assert.rejects(drop('gone.txt'), /no changes/);
  assert.match(git('stash', 'show', '-p', 'stash@{1}'), /\+two/);
  git('checkout', '-q', '--', 'web/b.txt');
  git('mv', 'a.txt', 'z.txt');
  await drop('z.txt');
  assert.deepEqual([fs.existsSync(path.join(root, 'a.txt')), fs.existsSync(path.join(root, 'z.txt'))], [true, false]);
});

test('two agents at work in one checkout are noticed once; a copy is a checkout of its own', async () => {
  const { root } = repo();
  const w = await new Worktrees().create(local, root, 'own');
  const s = (id, cwd, status = 'working') => ({ id, machineId: 'local', agent: 'claude', cwd, status });
  let sessions = [];
  const fleet = Object.assign(new EventEmitter(), { sessions: () => sessions, get: () => local });
  const overlap = new Overlap({ fleet });
  const fresh = [];
  overlap.on('new', (g) => fresh.push(g.sessions));
  const look = async (...list) => {
    sessions = list;
    await overlap.sync();
    return overlap.list().map((g) => [g.root, g.sessions]);
  };
  assert.deepEqual(await look(s('a', root), s('b', w.path), s('c', '/'), s('d', '/')), []);
  assert.deepEqual(await look(s('a', root), s('b', path.join(root, 'web'))), [[root, ['a', 'b']]]);
  await overlap.sync();
  assert.deepEqual(await look(s('a', root), s('b', path.join(root, 'web'), 'idle')), []);
  assert.deepEqual(fresh, [['a', 'b']]);
  overlap.stop();
});
