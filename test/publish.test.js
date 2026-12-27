// From a branch to a pull request: real repositories, a bare one as the
// server, and a stand-in for gh.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = fs.realpathSync(tempDir());
const bin = path.join(dir, 'bin');
fs.mkdirSync(bin);
Object.assign(process.env, { VICAR_DATA_DIR: path.join(dir, 'data'), VICAR_LOG_LEVEL: 'error', HOME: dir, GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null', PATH: `${bin}:${process.env.PATH}` });
fs.writeFileSync(path.join(dir, 'gitconfig'), '[user]\nname = Test\nemail = test@example.com\n');
// The one of the tests, or none at all.
const gh = (script) => fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
gh('exit 1');

const { comparePage, draftPull, lookForPull, openPull, parseRemote, publicBranch, pushBranch, readBranch } = await import('../src/fleet/publish.js');
const { Worktrees } = await import('../src/fleet/worktrees.js');
const { LocalTransport } = await import('../src/fleet/transports.js');
const transport = new LocalTransport();
const local = { id: 'local', label: 'here', exec: (script, { input, timeoutMs } = {}) => transport.exec(script, timeoutMs, input) };

let n = 0;
function repo() {
  const at = path.join(dir, `r${++n}`);
  const [root, server] = [path.join(at, 'shop'), path.join(at, 'server.git')];
  fs.mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', server]);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (name, text = name) => {
    fs.writeFileSync(path.join(root, name), `${text}\n`);
    git('add', '-A');
    git('commit', '-qm', `Add ${name}`);
  };
  git('init', '-q', '-b', 'main');
  commit('a.txt');
  git('remote', 'add', 'origin', server);
  git('push', '-q', 'origin', 'main');
  const there = (ref) => execFileSync('git', ['-C', server, 'rev-parse', '-q', '--verify', ref], { encoding: 'utf8' }).trim();
  return { root, server, git, commit, there };
}
/** The remote looks like a web one, but is pushed to the bare one. */
const disguise = ({ git, server }, url) => {
  git('config', `url.${server}.insteadOf`, url);
  git('remote', 'set-url', 'origin', url);
};

test('the branch against its base, and pushing exactly what was shown', async () => {
  const { root, git, commit, there } = repo();
  git('checkout', '-qb', 'fix/login', 'origin/main'); // follows origin/main, which must not get it
  commit('b.txt');
  fs.writeFileSync(path.join(root, 'open.txt'), 'not committed');
  const b = await readBranch(local, root, { diff: true });
  assert.deepEqual([b.branch, b.base, b.baseName, b.remote, b.count, b.pushed], ['fix/login', 'origin/main', 'main', 'origin', 1, false]);
  assert.match(b.diff, /\+b\.txt/);
  assert.doesNotMatch(b.diff, /open\.txt/);
  assert.equal('url' in publicBranch(b), false);
  const main = there('main');

  commit('c.txt'); // the agent went on
  await assert.rejects(pushBranch(local, root, { head: b.head }), /changed there meanwhile/);
  const { head } = await readBranch(local, root);
  await pushBranch(local, root, { head });
  assert.deepEqual([there('fix/login'), there('main')], [head, main]);
  assert.equal((await readBranch(local, root)).pushed, true);
});

test('what others pushed is never overwritten; what the hook says is passed on', async () => {
  const { root, server, git, commit, there } = repo();
  git('checkout', '-qb', 'fix');
  commit('b.txt');
  await pushBranch(local, root, await readBranch(local, root));
  const other = path.join(path.dirname(root), 'other');
  execFileSync('git', ['clone', '-q', '-b', 'fix', server, other]);
  execFileSync('git', ['-C', other, 'commit', '-q', '--allow-empty', '-m', 'theirs']);
  execFileSync('git', ['-C', other, 'push', '-q'], { stdio: 'ignore' });
  const theirs = there('fix');
  git('commit', '-q', '--amend', '-m', 'mine');
  await assert.rejects(pushBranch(local, root, await readBranch(local, root)), /has commits on the server that are not here/);
  assert.equal(there('fix'), theirs);
  git('checkout', '-qb', 'more');
  fs.writeFileSync(path.join(root, '.git/hooks/pre-push'), '#!/bin/sh\necho "tests failed"; exit 1\n', { mode: 0o755 });
  await assert.rejects(pushBranch(local, root, await readBranch(local, root)), /tests failed/);
  assert.throws(() => there('more'));
});

test('a copy goes back to the branch it was made from', async () => {
  const { root, git, commit } = repo();
  git('checkout', '-qb', 'develop');
  commit('d.txt');
  git('push', '-q', 'origin', 'develop');
  const trees = new Worktrees(path.join(dir, `w${n}.json`));
  const w = await trees.create(local, root, 'x');
  assert.equal(w.from, 'develop');
  assert.equal((await readBranch(local, w.path, { from: w.from })).baseName, 'develop');
  assert.equal((await readBranch(local, w.path)).baseName, 'main');
  assert.equal((await readBranch(local, w.path, { from: '$(touch pwned)' })).baseName, 'main');
});

test('without a remote or a commit there is nothing to push', async () => {
  const root = path.join(dir, 'alone');
  fs.mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
  const b = await readBranch(local, root);
  assert.deepEqual([b.branch, b.head, b.remote, b.base, b.count], ['main', null, null, null, 0]);
  await assert.rejects(pushBranch(local, root, { head: 'a'.repeat(40) }), /no remote/);
});

test('remotes and the pages of their providers', () => {
  const at = { host: 'github.com', path: 'me/shop' };
  for (const url of ['git@github.com:me/shop.git', 'ssh://git@github.com:22/me/shop.git', 'https://user:secret@github.com/me/shop.git/', 'https://github.com/me/shop']) {
    const { ssh, ...rest } = parseRemote(url);
    assert.deepEqual(rest, at, url);
  }
  for (const url of ['/srv/git/shop.git', '../shop', 'file:///srv/shop', '-oProxyCommand=x:me/shop', 'https://github.com/me/../x', 'git@h:shop', 'ext::sh -c x']) assert.equal(parseRemote(url), null, url);
  const pull = { base: 'main', branch: 'vicar/a b&c', title: 'T & t' };
  assert.equal(comparePage(at, pull), 'https://github.com/me/shop/compare/main...vicar/a%20b%26c?expand=1&title=T+%26+t');
  assert.match(comparePage({ host: 'gitlab.example.com', path: 'g/s/p' }, pull), /^https:\/\/gitlab\.example\.com\/g\/s\/p\/-\/merge_requests\/new\?.*source_branch.*=vicar%2Fa/);
  assert.match(comparePage({ host: 'bitbucket.org', path: 'g/p' }, pull), /pull-requests\/new\?source=/);
});

test('without gh the branch is pushed and the page of the provider is given', async () => {
  for (const url of ['https://user:secret@github.com/me/shop.git', 'git@github.com:me/shop.git']) {
    const r = repo();
    r.git('checkout', '-qb', 'fix');
    r.commit('b.txt');
    disguise(r, url);
    // What is asked for the address must be the one of the web, not the bare one behind it.
    const machine = { ...local, exec: async (s, o) => (await local.exec(s, o)).replace(`\x1e${r.server}\x1e`, `\x1e${url}\x1e`) };
    const { head } = await readBranch(machine, r.root);
    await assert.rejects(openPull(machine, r.root, { head, title: ' ' }), /title/);
    await assert.rejects(openPull(machine, r.root, { head, title: 'x', base: 'fix' }), /branch of its own/);
    await assert.rejects(openPull(machine, r.root, { head, title: 'x', base: '--web' }), /Into which branch/);
    const done = await openPull(machine, r.root, { head, title: 'Fix it', body: 'why' });
    assert.deepEqual(done, { url: 'https://github.com/me/shop/compare/main...fix?expand=1&title=Fix+it&body=why', created: false });
    assert.equal(r.there('fix'), head);
  }
});

test('with gh signed in it opens the pull request, once', async () => {
  const r = repo();
  r.git('checkout', '-qb', 'fix');
  r.commit('b.txt');
  const url = 'https://github.com/me/shop.git';
  disguise(r, url);
  const machine = { ...local, exec: async (s, o) => (await local.exec(s, o)).replace(`\x1e${r.server}\x1e`, `\x1e${url}\x1e`) };
  const said = path.join(dir, 'gh-args');
  gh(`case "$1 $2" in "auth status") exit 0;; "pr list") [ -e ${dir}/open ] && echo https://github.com/me/shop/pull/7;; "pr create") printf '%s\\n' "$@" > ${said}; touch ${dir}/open; echo https://github.com/me/shop/pull/7;; esac; exit 0`);
  const { head } = await readBranch(machine, r.root);
  const title = `It's $(touch ${dir}/pwned)`;
  assert.deepEqual(await openPull(machine, r.root, { head, title, body: '- one\n- `two`' }), { url: 'https://github.com/me/shop/pull/7', created: true });
  assert.deepEqual(fs.readFileSync(said, 'utf8').trim().split('\n'), ['pr', 'create', '--repo', 'github.com/me/shop', '--base', 'main', '--head', 'fix', '--title', title, '--body', '- one', '- `two`']);
  assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);
  fs.rmSync(said);
  assert.equal((await lookForPull(machine, await readBranch(machine, r.root))).pr, 'https://github.com/me/shop/pull/7');
  assert.equal((await openPull(machine, r.root, { head, title: 'again' })).created, true);
  assert.equal(fs.existsSync(said), false, 'no second one');
  gh('case "$1 $2" in "pr create") echo "no permission" >&2; exit 1;; esac; exit 0');
  await assert.rejects(openPull(machine, r.root, { head, title: 'x' }), /is pushed, but .* no permission/s);
  gh('exit 1');
});

test('a draft is cut to what fits, and gets the commits and the diff', async () => {
  let asked;
  const engine = async (job) => ((asked = job), { title: ' Fix\n it ', body: ' b ' });
  assert.deepEqual(await draftPull(engine, { branch: 'x', baseName: 'main', commits: [{ subject: 'one' }], diff: 'd'.repeat(50_000) }), { title: 'Fix it', body: 'b' });
  assert.deepEqual([asked.input.commits, asked.input.diff.length], [['one'], 40_000]);
});
