// Machines whose agents run here and work there over SSH (herdr/remotes.js,
// remote/files.js), without SSH: scripts run in a local sh instead.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = path.join(dir, 'data');
process.env.VICAR_LOG_LEVEL = 'error';
const { RemoteMachine, RemotePanes, addRemote, listRemotes, plainFolder, remoteKey, removeRemote } = await import('../src/herdr/remotes.js');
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

const SNAP = {
  workspaces: [{ workspace_id: 'w1' }, { workspace_id: 'w2' }, { workspace_id: 'w3' }],
  tabs: [{ tab_id: 't1' }, { tab_id: 't2' }],
  panes: [{ pane_id: 'p1', terminal_id: 'a', workspace_id: 'w1', tab_id: 't1' }, { pane_id: 'p2', terminal_id: 'b', workspace_id: 'w2', tab_id: 't2' }],
  agents: [{ pane_id: 'p1', name: 'one' }, { pane_id: 'p2', name: 'two' }],
};

test('every pane shows on exactly one machine, also after a restart', () => {
  const file = path.join(dir, 'panes.json');
  new RemotePanes(file).add('b', 'box');
  const panes = new RemotePanes(file);
  const ids = (s) => [s.workspaces.map((w) => w.workspace_id), s.tabs.map((t) => t.tab_id), s.panes.map((p) => p.pane_id), s.agents.map((a) => a.pane_id)];
  assert.deepEqual(ids(panes.part(SNAP, null)), [['w1', 'w3'], ['t1'], ['p1'], ['p1']]);
  assert.deepEqual(ids(panes.part(SNAP, 'box')), [['w2'], ['t2'], ['p2'], ['p2']]);
  panes.prune([SNAP.panes[0]]);
  assert.equal(panes.of({ terminal_id: 'b' }), null);
});

function world(screen, folder = '/srv/shop') {
  const calls = [];
  const panes = new RemotePanes(path.join(tempDir(), 'p.json'));
  const local = {
    status: 'online', panes, all: SNAP, agentNames: ['one', 'two'], on() {}, off() {},
    async call(method, params) {
      calls.push([method, params]);
      if (method === 'workspace.create') return { root_pane: { pane_id: 'p9', terminal_id: 'z' } };
      if (method === 'pane.read') return { read: { text: screen } };
      return { type: 'ok' };
    },
  };
  const run = async (id, script) => {
    if (/nowhere/.test(script)) throw Object.assign(new Error('exit 3'), { exitCode: 3 });
    return `${folder}\n`;
  };
  return { calls, panes, machine: new RemoteMachine({ id: 'box', label: 'box', host: 'h', username: 'root', port: 22 }, { local, run }) };
}

test('a new pane is handed out once its shell works over there', async () => {
  const { machine, calls, panes } = world('$ exec …\nvicar-remote-ready\n[box] /srv/shop $');
  const res = await machine.call('workspace.create', { cwd: '~/shop', label: 'shop' });
  assert.equal(res.root_pane.pane_id, 'p9');
  assert.equal(panes.of({ terminal_id: 'z' }), 'box');
  assert.equal(calls[0][1].cwd, undefined); // that folder is not on this machine
  assert.match(calls[1][1].text, /^exec '.*enter\.sh' '.*box' '\/srv\/shop'$/);
  await machine.call('agent.start', { kind: 'claude', pane_id: 'p9', args: ['--model', 'opus'] });
  const { args } = calls.at(-1)[1];
  assert.ok(args.includes('--disallowedTools') && args.at(-1) === 'opus');
  await assert.rejects(machine.call('agent.start', { kind: 'opencode' }), /claude, codex/);
});

test('without that shell the pane is closed: no agent may start in it', async () => {
  const { machine, calls } = world('vicar: cannot open /srv/shop on box');
  await assert.rejects(machine.call('workspace.create', { cwd: '/srv/shop' }), /cannot open/);
  assert.deepEqual(calls.at(-1), ['pane.close', { pane_id: 'p9' }]);
  const before = calls.length;
  await assert.rejects(machine.call('workspace.create', { cwd: '/nowhere' }), /not there/);
  assert.equal(calls.length, before);
});

test('a folder name from the other machine cannot press keys or point elsewhere', async () => {
  for (const bad of ['/srv/a\ntouch /x\n', '/srv/a\x1b[201~\rid\r', '/srv/a\x15id', '/srv/a\x9b', '/a/../home/me', '//home/me', '/a/./b', '/a/', 'srv', '', '/']) {
    const { machine, calls } = world('vicar-remote-ready', bad);
    await assert.rejects(machine.call('workspace.create', { cwd: '/srv/a' }), /cannot be started/, JSON.stringify(bad));
    assert.deepEqual(calls, [], 'no pane, nothing typed');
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

test('removing a machine whose agents are still open is refused; forced, they stay in sight', async () => {
  const { Fleet } = await import('../src/herdr/fleet.js');
  const { EventEmitter } = await import('node:events');
  addRemote({ id: 'old', host: '192.0.2.6', username: 'dev', hostKeys: HOST_KEY });
  const panes = new RemotePanes();
  panes.add('b', 'old');
  const fleet = new Fleet({ vault: Object.assign(new EventEmitter(), { unlocked: false }) });
  const local = Object.assign(new EventEmitter(), { id: 'local', label: 'here', kind: 'local', def: { kind: 'local' }, status: 'online', error: null, all: SNAP, panes, stop() {}, info: {}, get snapshot() { return panes.part(this.all, null); } });
  fleet.machines.set('local', local);
  fleet.syncRemotes();
  assert.throws(() => removeRemote('old'), (err) => err.code === 'STILL_OPEN' && /old: 1/.test(err.message));
  assert.equal(removeRemote('old', { force: true }), true);
  fleet.syncRemotes();
  assert.deepEqual(fleet.sessions().map((s) => [s.id, s.machine]), [['local/p1', 'here'], ['old/p2', 'old (removed)']]);
  const { machine } = fleet.locate('old/p2'); // can still be read and closed
  assert.equal(machine.publicState().removed, true);
  await assert.rejects(machine.exec(':'), /removed/);
  await assert.rejects(machine.call('tab.create', {}), /removed/);
  local.all = { workspaces: [], tabs: [], panes: [], agents: [] };
  fleet.syncRemotes();
  assert.equal(fleet.get('old'), null);
  assert.throws(() => addRemote({ id: 'local', host: 'box', username: 'dev', hostKeys: HOST_KEY }), /this computer/);
  fleet.stopAll();
});
