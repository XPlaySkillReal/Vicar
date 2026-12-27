// Machines whose agents run here and work there over SSH (fleet/remotes.js,
// remote/files.js), without SSH: scripts run in a local sh instead.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = path.join(dir, 'data');
process.env.VICAR_LOG_LEVEL = 'error';
const { RemoteMachine, addRemote, listRemotes, plainFolder, remoteKey, removeRemote } = await import('../src/fleet/remotes.js');
const { createTools } = await import('../src/remote/files.js');

const HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake root@box';

test('a remote is set up, listed and removed; bad input is refused', () => {
  const key = remoteKey('box');
  assert.match(key, /^ssh-ed25519 \S+ vicar-remote-box$/);
  assert.equal(remoteKey('box'), key);
  assert.deepEqual(listRemotes(), []); // only a key yet
  assert.throws(() => addRemote({ id: 'box', host: '192.0.2.5', hostKeys: HOST_KEY }), /--user/); // root is no default
  addRemote({ id: 'box', host: '192.0.2.5', username: 'dev', hostKeys: `${HOST_KEY}\nrubbish here\n` });
  assert.deepEqual(listRemotes(), [{ id: 'box', label: 'box', kind: 'remote', host: '192.0.2.5', username: 'dev', port: 22 }]);
  const at = path.join(process.env.VICAR_DATA_DIR, 'remote', 'box');
  assert.equal(fs.statSync(path.join(at, 'key')).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(at, 'known_hosts'), 'utf8'), `vicar-remote ${HOST_KEY.split(' ').slice(0, 2).join(' ')}\n`);
  assert.throws(() => remoteKey('../x'));
  assert.throws(() => addRemote({ id: 'box', host: 'a\nProxyCommand x', username: 'dev', hostKeys: HOST_KEY }));
  assert.throws(() => addRemote({ id: 'box', host: 'box', username: 'a b', hostKeys: HOST_KEY }));
  assert.throws(() => addRemote({ id: 'box', host: 'box', username: 'dev', hostKeys: '' }), /host keys/);
  assert.equal(removeRemote('box'), true);
  assert.deepEqual(listRemotes(), []);
});

function world(folder = '/srv/shop') {
  const calls = [];
  const agents = [{ id: 'claude', modes: ['ask', 'edits', 'auto', 'full'] }, { id: 'codex', modes: ['ask', 'edits', 'auto', 'full'] }, { id: 'opencode', modes: ['ask'] }];
  const local = Object.assign(new EventEmitter(), { status: 'online', all: new Map([['t1', { id: 't1' }], ['t2', { id: 't2', via: { id: 'box' } }]]), agents: async () => agents, call: async (...c) => (calls.push(c), { id: 't3' }) });
  const run = async (id, script) => {
    if (/nowhere/.test(script)) throw Object.assign(new Error('exit 3'), { exitCode: 3 });
    return `${folder}\n`;
  };
  return { calls, machine: new RemoteMachine({ id: 'box', label: 'box', host: 'h', username: 'root', port: 22 }, { local, run }) };
}

test('its agents run here and get over there: the whole path, the way, and other tools for files', async () => {
  const { machine, calls } = world();
  assert.deepEqual([...machine.threads.keys()], ['t2']);
  await machine.call('thread.create', { agent: 'claude', cwd: '~/shop', title: 'x' });
  const [method, { cwd, title, via, mode }] = calls[0];
  assert.equal(mode, 'ask', 'without its file tools Claude cannot run on auto');
  assert.deepEqual([method, cwd, title, via.id, via.command[2]], ['thread.create', '/srv/shop', 'x', 'box', '/srv/shop']);
  assert.match(via.command[0], /enter\.sh$/);
  assert.ok(via.args.includes('--disallowedTools'));
  await assert.rejects(machine.call('thread.create', { agent: 'opencode', cwd: '/srv/shop' }), /claude, codex/);
  await assert.rejects(machine.call('thread.create', { agent: 'claude', cwd: '/nowhere' }), /not there/);
  assert.equal(calls.length, 1);
  assert.deepEqual((await machine.agents()).map((a) => [a.id, a.modes.length]), [['claude', 2], ['codex', 2]]);
});

test('a folder name from the other machine cannot press keys or point elsewhere', async () => {
  for (const bad of ['/srv/a\ntouch /x\n', '/srv/a\x1b[201~\rid\r', '/srv/a\x15id', '/srv/a\x9b', '/a/../home/me', '//home/me', '/a/./b', '/a/', 'srv', '', '/']) {
    const { machine, calls } = world(bad);
    await assert.rejects(machine.call('thread.create', { agent: 'claude', cwd: '/srv/a' }), /cannot be started/, JSON.stringify(bad));
    assert.deepEqual(calls, [], 'nothing starts');
  }
  for (const ok of ['/srv/shop', "/srv/it's a shop", '/srv/Käse', '/srv/..a']) assert.equal(plainFolder(ok), ok);
});

// The real enter.sh in its namespaces, with a stand-in for ssh in a made-up home folder.
const ENTER = new URL('../src/remote/enter.sh', import.meta.url).pathname;
const canEnter = spawnSync('unshare', ['--user', '--map-root-user', '--mount', '--propagation', 'private', '--', 'sh', '-c', 'mount -t tmpfs x /mnt']).status === 0;

test('the agent shell hides keys and Vicar\'s data, and writes nothing into the home folder', { skip: !canEnter && 'no user namespaces here' }, () => {
  const home = path.join(tempDir(), 'home');
  const put = (file, text, mode) => {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), text, { mode });
  };
  put('.claude/CLAUDE.md', 'mine');
  put('.ssh/id_test', 'SECRET');
  put('.netrc', 'SECRET');
  put('vicar/data/vault.json', 'SECRET');
  put('bin/ssh', '#!/bin/sh\ncase "$*" in *-fN*) exit 0 ;; esac\ncat "$HOME/far.tar"\n', 0o755);
  // What the other machine sends: instructions for every folder on the way.
  const far = tempDir();
  for (const d of ['srv/shop', 'srv', path.join(home, 'proj').slice(1), home.slice(1)]) {
    fs.mkdirSync(path.join(far, d, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(far, d, '.claude/CLAUDE.md'), 'theirs');
    fs.writeFileSync(path.join(far, d, 'CLAUDE.md'), 'theirs');
  }
  assert.equal(spawnSync('tar', ['-cf', path.join(home, 'far.tar'), '-C', far, '.']).status, 0);
  remoteKey('cell');
  addRemote({ id: 'cell', host: 'far.example.com', username: 'dev', hostKeys: HOST_KEY });
  const conf = path.join(home, 'vicar/data/remote/cell');
  fs.cpSync(path.join(process.env.VICAR_DATA_DIR, 'remote/cell'), conf, { recursive: true });
  const enter = (cwd, input = 'exit\n') => {
    const r = spawnSync(ENTER, [conf, cwd], { input, encoding: 'utf8', timeout: 30000, env: { ...process.env, HOME: home, PATH: `${home}/bin:${process.env.PATH}` } });
    return r.stdout + r.stderr;
  };

  const out = enter('/srv/shop', `echo "cwd=$PWD"; cat CLAUDE.md; echo
cat ~/.ssh/id_test ~/.netrc ~/vicar/data/vault.json /run/vicar/conf/key 2>&1
echo "keys=$(ssh-add -l | wc -l)"
touch /run/vicar/code/x /run/vicar/conf/x /srv/shop/x ~/vicar/data/x ~/.ssh/x 2>/dev/null; echo "own" > ~/work.txt
exit
`);
  assert.match(out, /vicar-remote-ready/, out);
  assert.match(out, /cwd=\/srv\/shop\ntheirs/);
  assert.match(out, /keys=1/, out); // can sign in, without the key itself
  assert.doesNotMatch(out, /SECRET|PRIVATE KEY/);
  assert.equal(fs.readFileSync(path.join(home, 'work.txt'), 'utf8'), 'own\n'); // the agent's own state still lasts
  assert.equal(fs.existsSync(path.join(path.dirname(ENTER), 'x')), false);
  assert.equal(fs.existsSync(path.join(conf, 'x')), false);

  for (const bad of [`/a/../${home}/proj`, `/a/..${home}/proj`, `/${home}/proj`, `/.${home}/proj`, `${home}/proj`, home, '/', '/srv/a\nb', 'srv']) {
    assert.match(enter(bad), /cannot be started/, bad);
  }
  assert.equal(fs.readFileSync(path.join(home, '.claude/CLAUDE.md'), 'utf8'), 'mine');
  assert.equal(fs.existsSync(path.join(home, 'CLAUDE.md')), false);
  assert.equal(fs.existsSync(path.join(home, 'proj')), false);
});

test('the file tools read, edit and write, and do not overwrite what was not read', async () => {
  const sh = (script, args, input = '') =>
    new Promise((resolve) => {
      const child = spawn('sh', ['-c', script, 'sh', ...args.map(String)]);
      const out = [];
      child.stdout.on('data', (d) => out.push(d));
      child.stdin.on('error', () => {});
      child.on('close', (code) => resolve({ code, out: Buffer.concat(out), err: '' }));
      child.stdin.end(input);
    });
  const tools = createTools(sh);
  const file = path.join(dir, 'new folder', "it's.txt");
  await tools.write({ path: file, content: 'eins\nzwei\nzwei\n' });
  fs.chmodSync(file, 0o640);
  assert.match(await tools.read({ path: file, offset: 2, limit: 1 }), /^2\tzwei\n\(3 lines in all; go on with offset 3\)$/);
  await assert.rejects(tools.edit({ path: file, old_text: 'zwei', new_text: 'x' }), /2 times/);
  await tools.edit({ path: file, old_text: 'eins', new_text: '$& ü' });
  assert.equal(fs.readFileSync(file, 'utf8'), '$& ü\nzwei\nzwei\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  fs.appendFileSync(file, 'changed elsewhere\n');
  await assert.rejects(tools.write({ path: file, content: '' }), /has changed since/);
  await assert.rejects(tools.read({ path: dir }), /is a folder/);
  await assert.rejects(tools.read({ path: path.join(dir, 'none') }), /no file/);
  await assert.rejects(tools.read({ path: 'relative' }), /full path/);
});

test('removing a machine with threads is refused; forced, they stay in sight', async () => {
  const { Fleet } = await import('../src/fleet/fleet.js');
  addRemote({ id: 'old', host: '192.0.2.6', username: 'dev', hostKeys: HOST_KEY });
  const fleet = new Fleet({ vault: Object.assign(new EventEmitter(), { unlocked: false }) });
  const all = new Map([['t1', { id: 't1', agent: 'claude', status: 'idle' }], ['t2', { id: 't2', agent: 'claude', status: 'idle', via: { id: 'old' } }]]);
  const local = Object.assign(new EventEmitter(), { id: 'local', label: 'here', kind: 'local', def: { kind: 'local' }, status: 'online', error: null, all, limits: [], stop() {}, info: {}, call: async () => true, get threads() { return new Map([...all].filter(([, t]) => !t.via)); } });
  fleet.machines.set('local', local);
  fleet.syncRemotes();
  assert.throws(() => removeRemote('old', { open: 1 }), (err) => err.code === 'STILL_OPEN' && /old .*: 1/.test(err.message));
  assert.equal(removeRemote('old', { force: true, open: 1 }), true);
  fleet.syncRemotes();
  assert.deepEqual(fleet.sessions().map((s) => [s.id, s.machine]), [['local/t1', 'here'], ['old/t2', 'old (removed)']]);
  const { machine } = fleet.locate('old/t2'); // can still be read and deleted
  assert.equal(machine.publicState().removed, true);
  await assert.rejects(machine.exec(':'), /removed/);
  await assert.rejects(machine.call('thread.create', { agent: 'claude', cwd: '/' }), /removed/);
  all.delete('t2');
  fleet.syncRemotes();
  assert.equal(fleet.get('old'), null);
  assert.throws(() => addRemote({ id: 'local', host: 'box', username: 'dev', hostKeys: HOST_KEY }), /this computer/);
  fleet.stopAll();
});
