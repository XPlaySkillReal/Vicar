// Which project a folder belongs to, with real repositories.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = fs.realpathSync(tempDir());
const home = path.join(dir, 'home');
Object.assign(process.env, { HOME: home, VICAR_DATA_DIR: path.join(dir, 'data'), VICAR_LOG_LEVEL: 'error', GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null' });
fs.writeFileSync(path.join(dir, 'gitconfig'), '[user]\nname = Test\nemail = test@example.com\n[protocol "file"]\nallow = always\n');
const { Projects, guessProject } = await import('../src/fleet/projects.js');
const { LocalTransport } = await import('../src/fleet/transports.js');

const transport = new LocalTransport();
let calls = 0;
const local = { id: 'local', status: 'online', exec: (script, { timeoutMs } = {}) => (calls++, transport.exec(script, timeoutMs)) };
const fleet = { get: (id) => (id === 'local' ? local : null) };
const at = (...p) => path.join(home, ...p);
const mk = (...p) => (fs.mkdirSync(at(...p), { recursive: true }), at(...p));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
function repo(name) {
  const root = mk(name);
  git(root, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(root, 'web'));
  fs.writeFileSync(path.join(root, 'web/a.txt'), 'a');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'first');
  return root;
}

test('worktrees, folders inside and submodules belong to their project', async () => {
  const shop = repo("my shop's");
  const lib = repo('lib');
  git(shop, 'submodule', '--quiet', 'add', lib, 'vendor/lib');
  git(shop, 'worktree', 'add', '-q', at('elsewhere'));
  git(shop, 'worktree', 'add', '-q', `${shop}-worktrees/fix`);
  fs.mkdirSync(mk('plain/src/deep'), { recursive: true });
  fs.writeFileSync(at('plain/package.json'), '{}');
  mk('notes/a');
  const want = {
    [shop]: shop,
    [`${shop}/web`]: shop,
    [at('elsewhere/web')]: shop,
    [`${shop}-worktrees/fix`]: shop,
    [`${shop}/vendor/lib`]: shop,
    "~/my shop's/web": shop,
    [lib]: lib,
    [at('plain/src/deep')]: at('plain'),
    [at('notes/a')]: at('notes/a'),
    [home]: home,
  };
  const p = new Projects({ fleet });
  const places = Object.keys(want).map((cwd) => ({ machineId: 'local', cwd }));
  await p.learn(places);
  assert.deepEqual(Object.fromEntries(places.map(({ cwd }) => [cwd, p.of('local', cwd)])), want);
  assert.equal(calls, 1);
  await p.learn(places);
  assert.equal(calls, 1, 'known for a while');
  // Gone meanwhile, and Vicar started anew: still known.
  git(shop, 'worktree', 'remove', '--force', at('elsewhere'));
  const later = new Projects({ fleet });
  await later.learn(places);
  assert.equal(later.of('local', at('elsewhere/web')), shop);
});

test('a home directory in git is not the project of everything in it', async () => {
  git(home, 'init', '-q');
  const p = new Projects({ fleet, file: path.join(dir, 'other.json') });
  await p.learn([{ machineId: 'local', cwd: at('notes/a') }, { machineId: 'gone', cwd: '/srv/x' }]);
  assert.equal(p.of('local', at('notes/a')), at('notes/a'));
  assert.equal(p.sure('gone', '/srv/x'), false);
});

test('without the machine, the usual places of worktrees are known', () => {
  assert.equal(guessProject('/srv/shop-worktrees/fix/web'), '/srv/shop');
  assert.equal(guessProject('/srv/shop/.claude/worktrees/fix'), '/srv/shop');
  assert.equal(guessProject('/srv/shop-worktrees'), '/srv/shop-worktrees');
  assert.equal(guessProject('/srv/shop'), '/srv/shop');
});
