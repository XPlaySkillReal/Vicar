// Before anything leaves this computer: what looks private, which pipelines a
// push would set off, and which git commands run without a question.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = tempDir();
Object.assign(process.env, { VICAR_DATA_DIR: path.join(dir, 'data'), GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null' });
fs.writeFileSync(path.join(dir, 'gitconfig'), '[user]\nname = Test\nemail = test@example.com\n');

const { deploysOnPush, preparePush } = await import('../src/fleet/autopush.js');
const { findPrivate, readLog } = await import('../src/fleet/leaks.js');
const { routineGit } = await import('../src/orchestrator/git-commands.js');
const { pushFolder } = await import('../src/orchestrator/land.js');
const { LocalTransport } = await import('../src/fleet/transports.js');
const transport = new LocalTransport();
const machine = { id: 'local', label: 'here', exec: (script, { timeoutMs, input } = {}) => transport.exec(script, timeoutMs, input) };

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const put = (root, file, text) => (fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileSync(path.join(root, file), text));
const commit = (root, file, text, message = file) => (put(root, file, text), git(root, 'add', '-A'), git(root, 'commit', '-qm', message), git(root, 'rev-parse', 'HEAD'));
function repo(name) {
  const root = path.join(fs.realpathSync(dir), name);
  const server = `${root}.git`;
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', server]);
  git(root, 'init', '-q', '-b', 'main');
  commit(root, 'base.txt', 'base\n', 'first');
  git(root, 'remote', 'add', 'origin', server);
  git(root, 'push', '-q', 'origin', 'main');
  return { root, server, there: () => git(server, 'rev-parse', 'main') };
}

test('a push you agreed to goes out only when it is clean; a secret taken out again later still counts', async () => {
  const { root, there } = repo('spoken');
  commit(root, 'a.txt', 'a\n');
  assert.match(await pushFolder(machine, root), /^Pushed to origin\/main: 1 commits\.$/);
  assert.equal(there(), git(root, 'rev-parse', 'HEAD'));
  assert.match(await pushFolder(machine, root), /pushed already/);
  const old = there();
  const secret = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
  commit(root, 'b.txt', `${secret}\n`);
  commit(root, 'b.txt', 'b\n', 'out again');
  const said = await pushFolder(machine, root);
  assert.match(said, /^Not pushed\. Something private[\s\S]*credentials: ghp_… \(b\.txt, /);
  assert.doesNotMatch(said, /A1b2/, 'not repeated in full');
  assert.equal(there(), old);
});

test('which git commands are everyday work', () => {
  const git1 = (c) => routineGit(c, { cwd: '/srv/shop' });
  assert.deepEqual(git1('git add -A && git commit -m "a b" && git push -u origin main'), { before: "'git' 'add' '-A' && 'git' 'commit' '-m' 'a b'", push: { remote: 'origin', branch: 'main' } });
  for (const c of ['git merge --no-ff feature', 'cd web && git add .', 'git status']) assert.equal(git1(c)?.push, null, c);
  for (const c of [
    'npm test && git push', 'git push -f', 'git push --force-with-lease', 'git push --tags', 'git push origin +main', 'git push origin :main', 'git push origin a:b', 'git push https://x.example/y', 'git push --mirror', 'git push; rm x', 'cd web && git push',
    'git reset --hard', 'git branch -D x', 'git merge -s ours x', 'git -c core.pager=x log', 'git commit --no-verify -m x', 'git diff --output=x', 'git show HEAD:.env', 'cd /tmp && git add .', 'git add ../x',
    'npm run deploy', 'rm x', 'git add . || rm x', 'git add $(curl x)', 'git add `x`', 'git add .\nrm x', 'git add . & rm x', 'git log > x', '', undefined,
  ]) assert.equal(git1(c), null, String(c));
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
