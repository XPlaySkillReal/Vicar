// Files attached to a prompt: kept on the Vicar server, copied into the
// agent's folder (on this computer or over SSH), named in the prompt, and
// handed on by the orchestrator with `vicar send --attach`.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { tempDir } from './helpers.js';
import { SshTransport } from '../src/herdr/transports.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = path.join(dir, 'data');

const { Attachments, safeName, attachmentIds, withAttachments, placeScript } = await import('../src/attachments.js');

const stream = (...chunks) => Readable.from(chunks.map((c) => Buffer.from(c)));

test('file names are safe and stay readable', () => {
  assert.equal(safeName('Screenshot 2026-12-21 at 10.04.png'), 'Screenshot_2026-12-21_at_10.04.png');
  assert.equal(safeName('../../etc/passwd'), 'passwd');
  assert.equal(safeName('C:\\Users\\me\\Bericht für Max.pdf'), 'Bericht_für_Max.pdf');
  assert.equal(safeName('.bashrc'), 'bashrc');
  assert.equal(safeName('$(rm -rf ~);`x`.txt'), 'rm_-rf_x_.txt');
  assert.equal(safeName(''), 'file');
  const long = safeName('a'.repeat(200) + '.json');
  assert.equal(long.length, 80);
  assert.ok(long.endsWith('.json'));
});

test('ids from a request, and the prompt that names the files', () => {
  assert.deepEqual(attachmentIds(['abc', 'def', 'abc']), ['abc', 'def']);
  assert.deepEqual(attachmentIds('abc,def ghi'), ['abc', 'def', 'ghi']);
  assert.deepEqual(attachmentIds(undefined), []);
  assert.throws(() => attachmentIds(Array.from({ length: 11 }, (_, i) => `id${i}`)), /At most 10/);
  assert.equal(withAttachments('Fix this', []), 'Fix this');
  assert.equal(withAttachments('What is wrong here?', [{ path: '/home/me/app/.vicar/attachments/a1b2c3-shot.png' }]), 'What is wrong here?\n\nAttached file:\n- /home/me/app/.vicar/attachments/a1b2c3-shot.png');
  assert.equal(withAttachments('  ', [{ path: '/a' }, { path: '/b' }]), 'Attached files:\n- /a\n- /b');
});

test('uploads are stored with their name and type, limited in size, and pruned after a week', async () => {
  let now = 1_000_000_000_000;
  const store = new Attachments({ dir: path.join(dir, 'store'), maxBytes: 10, now: () => now });
  const meta = await store.receive(stream('hello ', 'you'), { name: 'notes.txt', type: 'text/plain; charset=utf-8' });
  assert.match(meta.id, /^[a-f0-9]{12}$/);
  assert.deepEqual({ ...meta, id: 'x' }, { id: 'x', name: 'notes.txt', type: 'text/plain', size: 9, at: now });
  assert.equal(fs.readFileSync(store.file(meta.id), 'utf8'), 'hello you');
  assert.deepEqual(store.get(meta.id), meta);
  // Ids are checked before they become paths.
  assert.equal(store.get('../../settings'), null);
  assert.equal(store.remove('../x'), false);

  await assert.rejects(store.receive(stream('0123456789', 'x'), { name: 'big.bin' }), (err) => err.status === 413);
  await assert.rejects(store.receive(stream(), { name: 'empty.txt' }), (err) => err.status === 400);
  // Failed uploads leave nothing behind.
  assert.deepEqual(fs.readdirSync(path.join(dir, 'store')), [meta.id]);

  assert.throws(() => store.resolve([meta.id, 'aaaaaaaaaaaa']), /no longer there/);
  now += 8 * 24 * 3600 * 1000;
  store.prune();
  assert.equal(store.get(meta.id), null);
});

test('delivery on this computer: into the agent folder, kept out of git', async () => {
  const store = new Attachments({ dir: path.join(dir, 'store2') });
  const shot = await store.receive(stream('PNGDATA'), { name: 'shot.png', type: 'image/png' });
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const [placed] = await store.deliver([shot.id], { machine: { kind: 'local', label: 'here' }, dir: project });
  assert.equal(placed.path, path.join(project, '.vicar', 'attachments', `${shot.id.slice(0, 6)}-shot.png`));
  assert.equal(fs.readFileSync(placed.path, 'utf8'), 'PNGDATA');
  assert.equal(fs.readFileSync(path.join(project, '.vicar', '.gitignore'), 'utf8'), '*\n');
  assert.equal(placed.name, 'shot.png');

  // No usable folder (gone, or not known): Vicar's cache folder in the home directory.
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const [elsewhere] = await store.deliver([shot.id], { machine: { kind: 'local', label: 'here' }, dir: path.join(dir, 'missing') });
    assert.equal(path.dirname(elsewhere.path), path.join(home, '.cache', 'vicar', '.vicar', 'attachments'));
  } finally {
    process.env.HOME = oldHome;
  }
});

/** An ssh2 client whose exec runs the command here, as sshd would there. */
function fakeSshClient(home, calls) {
  return {
    exec(command, cb) {
      calls.push(command);
      const child = spawn('sh', ['-c', command], { env: { ...process.env, HOME: home } });
      const ch = new EventEmitter();
      ch.stderr = new EventEmitter();
      ch.setEncoding = () => {};
      ch.stderr.setEncoding = () => {};
      ch.close = () => child.kill();
      ch.end = (data) => child.stdin.end(data);
      child.stdout.on('data', (d) => ch.emit('data', d.toString()));
      child.stderr.on('data', (d) => ch.stderr.emit('data', d.toString()));
      child.on('close', (code) => {
        ch.emit('exit', code);
        ch.emit('close');
      });
      cb(null, ch);
    },
  };
}

test('delivery over SSH: one sh script per file, the content on stdin', async () => {
  const store = new Attachments({ dir: path.join(dir, 'store3') });
  const log = await store.receive(stream('line 1\nline 2\n'), { name: "it's a log.txt", type: 'text/plain' });
  const home = path.join(dir, 'remote-home');
  fs.mkdirSync(path.join(home, 'app'), { recursive: true });
  const calls = [];
  const machine = { kind: 'ssh', label: 'box', transport: { client: fakeSshClient(home, calls), exec: SshTransport.prototype.exec } };

  // "~/app" is the agent's folder as herdr may report it.
  const [placed] = await store.deliver([log.id], { machine, dir: '~/app' });
  assert.equal(placed.path, path.join(home, 'app', '.vicar', 'attachments', `${log.id.slice(0, 6)}-it_s_a_log.txt`));
  assert.equal(fs.readFileSync(placed.path, 'utf8'), 'line 1\nline 2\n');
  assert.equal(fs.readFileSync(path.join(home, 'app', '.vicar', '.gitignore'), 'utf8'), '*\n');
  assert.equal((fs.statSync(placed.path).mode & 0o777).toString(8), '600');
  assert.match(calls[0], /^sh -c '/);

  // A folder that does not exist there: the cache folder in its home.
  const [fallback] = await store.deliver([log.id], { machine, dir: '/nowhere/at/all' });
  assert.equal(path.dirname(fallback.path), path.join(home, '.cache', 'vicar', '.vicar', 'attachments'));

  // Quotes in folder names cannot break out of the script.
  const odd = path.join(home, "it's; touch pwned");
  fs.mkdirSync(odd);
  const [quoted] = await store.deliver([log.id], { machine, dir: odd });
  assert.equal(path.dirname(quoted.path), path.join(odd, '.vicar', 'attachments'));
  assert.equal(fs.existsSync(path.join(home, 'pwned')), false);
  assert.ok(placeScript('/a', 'b.txt').includes("f=\"$a/\"'b.txt'"));
});

test('the orchestrator keeps files for your next message, typed or spoken, and gets them in its folder', async () => {
  const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');
  const store = new Attachments({ dir: path.join(dir, 'store4') });
  const shot = await store.receive(stream('PNG'), { name: 'error.png', type: 'image/png' });
  const brainDir = path.join(dir, 'brain');
  fs.mkdirSync(brainDir);
  const machine = { id: 'local', kind: 'local', label: 'here' };
  const settings = { get: () => ({ language: 'en', orchestrator: {} }) };
  const o = new Orchestrator({ settings, fleet: { setHidden() {}, get: () => machine, list: () => [], sessions: () => [] }, tasks: {}, attachments: store });
  o.brain.ensure = async () => ({ machineId: 'local', dir: brainDir });
  const turns = [];
  o.runTurn = async (item) => turns.push(item);
  const states = [];
  o.on('state', (s) => states.push(s.attachments.length));

  o.attach(shot);
  assert.deepEqual(o.publicState().attachments, [{ id: shot.id, name: 'error.png', type: 'image/png', size: 3 }]);
  // Only files, no words: still a message.
  o.say('');
  await new Promise((r) => setImmediate(r));
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].attachments.map((a) => a.id), [shot.id]);
  assert.deepEqual(o.publicState().attachments, []);
  assert.deepEqual(states, [1, 0, 0, 0].slice(0, states.length));

  const files = await o.placeFiles(turns[0]);
  const where = path.join(brainDir, '.vicar', 'attachments', `${shot.id.slice(0, 6)}-error.png`);
  assert.ok(fs.existsSync(where));
  assert.ok(files.includes(`- error.png (attachment ${shot.id}): ${where}`));
  assert.ok(files.includes('--attach <attachment id>'));
  const content = o.buildContent({ kind: 'user', text: '' }, files);
  assert.ok(content.includes('User: (no text, only the files below)'));

  // Removed before sending: gone from the next message.
  o.attach(shot);
  o.detach(shot.id);
  o.say('hello');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(turns[1].attachments, []);
  assert.throws(() => {
    for (let i = 0; i < 11; i++) o.attach(shot);
  }, /At most 10/);
});

test('vicar send --attach copies the files to the agent and names them in its prompt', async () => {
  const { parseCli } = await import('../src/orchestrator/cli.js');
  const { ToolRunner } = await import('../src/orchestrator/tools.js');
  assert.deepEqual(parseCli(['send', 'local/w1:p1', 'look at this', '--attach', 'a1,b2']).args, { session: 'local/w1:p1', text: 'look at this', attach: 'a1,b2' });

  const store = new Attachments({ dir: path.join(dir, 'store5') });
  const spec = await store.receive(stream('# Spec'), { name: 'spec.md', type: 'text/markdown' });
  const project = path.join(dir, 'agent-project');
  fs.mkdirSync(project);
  const prompts = [];
  const machine = {
    id: 'local',
    kind: 'local',
    label: 'here',
    call: async (method, params) => prompts.push({ method, ...params }),
  };
  const session = { id: 'local/w1:p1', paneId: 'w1:p1', agent: 'claude', name: 'api', cwd: project, machine: 'here' };
  const fleet = { resolve: () => ({ machine, session }) };
  const tasks = { create: (t) => ({ id: 't1', ...t }) };
  const settings = { get: () => ({ orchestrator: { confirmDangerous: true } }) };
  const runner = new ToolRunner({ fleet, tasks, settings, attachments: store, confirm: async () => true });
  const res = await runner.run('send_prompt', { session: 'api', text: 'Implement the spec.', attach: spec.id });
  assert.equal(res.ok, true, res.text);
  const where = path.join(project, '.vicar', 'attachments', `${spec.id.slice(0, 6)}-spec.md`);
  assert.equal(prompts[0].method, 'agent.prompt');
  assert.equal(prompts[0].text, `Implement the spec.\n\nAttached file:\n- ${where}`);
  assert.ok(res.text.includes('spec.md'));
  const missing = await runner.run('send_prompt', { session: 'api', text: 'x', attach: 'aaaaaaaaaaaa' });
  assert.equal(missing.ok, false);
  assert.match(missing.text, /no longer there/);
});

test('all files together have a limit, those still coming in included', async () => {
  const store = new Attachments({ dir: path.join(dir, 'full'), maxBytes: 10, maxKept: 25 });
  const first = await store.receive(stream('12345678'), { name: 'a' });
  const slow = new Readable({ read() {} });
  const coming = store.receive(slow, { name: 'b' });
  await assert.rejects(store.receive(stream('x'), { name: 'c' }), (err) => err.status === 507);
  slow.push('12');
  slow.push(null);
  await coming;
  await store.receive(stream('x'), { name: 'c' });
  store.remove(first.id);
  const many = Array.from({ length: 11 }, () => new Readable({ read() {} }));
  const big = new Attachments({ dir: path.join(dir, 'many') });
  const all = many.map((s) => big.receive(s, { name: 'x' }));
  await assert.rejects(all.at(-1), (err) => err.status === 429);
  for (const s of many) s.push('x'), s.push(null);
  await Promise.all(all.slice(0, 10));
});
