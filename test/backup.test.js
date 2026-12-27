// Backup and restore of the data folder, and files damaged by a crash.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = path.join(dir, 'data');
process.env.VICAR_LOG_LEVEL = 'error';
const { backup, noteRunning, noteStopped, openBackup, restore, runningPid } = await import('../src/backup.js');
const { damaged, holdsList, readKept } = await import('../src/config.js');

const PASSWORD = 'a backup password';
const put = (root, name, text) => {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), text, { mode: 0o600 });
};
const list = (root) => fs.readdirSync(root, { recursive: true }).filter((f) => fs.statSync(path.join(root, f)).isFile()).sort();

test('a backup brings everything back but what can be downloaded again; the old files are kept', async () => {
  const from = path.join(dir, 'from');
  const kept = { 'settings.json': '{"a":1}', 'vault.json': 'box', 'notes/Über uns.md': 'ä€', 'remote/box/key': 'PRIVATE KEY', 'memory/items.json': '{}' };
  for (const [n, t] of Object.entries(kept)) put(from, n, t);
  for (const n of ['voice/model.bin', 'run/x.sock', 'attachments/a/data', 'setup-code', 'vicar.pid', 'tasks.json.1.2.tmp', 'plans.json.damaged-1', 'notes/x.md.1.tmp']) put(from, n, 'no');
  fs.symlinkSync('/etc/hostname', path.join(from, 'link'));
  const file = path.join(dir, 'v.backup');
  const made = await backup(file, PASSWORD, from);
  assert.deepEqual([made.files, made.skipped], [Object.keys(kept).sort(), ['link']]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(file, 'latin1'), /PRIVATE KEY|settings\.json/);
  await assert.rejects(backup(file, PASSWORD, from), /already there/);
  await assert.rejects(backup(path.join(dir, 'w'), 'short', from), /at least 10/);

  const to = path.join(dir, 'to');
  put(to, 'settings.json', 'newer');
  put(to, 'later.json', '[]');
  put(to, 'voice/model.bin', 'big');
  await assert.rejects(restore(file, 'another password', to), /password is wrong/);
  assert.deepEqual(list(to), ['later.json', 'settings.json', 'voice/model.bin']); // untouched
  const { old } = await restore(file, PASSWORD, to);
  for (const [n, t] of Object.entries(kept)) assert.equal(fs.readFileSync(path.join(to, n), 'utf8'), t);
  assert.equal(fs.existsSync(path.join(to, 'later.json')), false);
  assert.equal(fs.readFileSync(path.join(to, 'voice/model.bin'), 'utf8'), 'big');
  assert.equal(fs.statSync(path.join(to, 'remote/box/key')).mode & 0o777, 0o600);
  assert.deepEqual(list(old), ['later.json', 'settings.json']);
  assert.deepEqual(fs.readdirSync(to).filter((n) => n.startsWith('restoring')), []);
});

test('a backup that was changed is refused, header included', async () => {
  const from = path.join(dir, 'from2');
  put(from, 'settings.json', '{}');
  const file = path.join(dir, 'x.backup');
  await backup(file, PASSWORD, from);
  const raw = fs.readFileSync(file);
  for (const at of [raw.length - 20, raw.indexOf('"at"') + 7]) {
    const bad = Buffer.from(raw);
    bad[at] ^= 1;
    fs.writeFileSync(path.join(dir, 'bad'), bad);
    await assert.rejects(openBackup(path.join(dir, 'bad'), PASSWORD));
  }
  fs.writeFileSync(path.join(dir, 'bad'), 'hello');
  await assert.rejects(openBackup(path.join(dir, 'bad'), PASSWORD), /not a Vicar backup/);
});

test('the command: a password file, and no restore under a running Vicar', async () => {
  const data = path.join(dir, 'cli');
  put(data, 'settings.json', '{}');
  put(dir, 'pw', `${PASSWORD}\n`);
  const vicar = (...args) => spawnSync(process.execPath, [new URL('../bin/vicar.js', import.meta.url).pathname, ...args], { env: { ...process.env, VICAR_DATA_DIR: data }, encoding: 'utf8' });
  const file = path.join(dir, 'cli.backup');
  assert.match(vicar('backup', file).stderr, /--password-file/);
  assert.equal(vicar('backup', file, '--password-file', path.join(dir, 'pw')).status, 0);
  noteRunning(data);
  assert.equal(runningPid(data), process.pid);
  assert.match(vicar('restore', file, '--password-file', path.join(dir, 'pw')).stderr, /Vicar is running/);
  noteStopped(data);
  assert.equal(vicar('restore', file, '--password-file', path.join(dir, 'pw')).status, 0);
  assert.equal(fs.readdirSync(data).some((n) => n.startsWith('before-restore-')), true);
});

test('a damaged file is put aside, and Vicar starts with the rest', async () => {
  const data = process.env.VICAR_DATA_DIR;
  for (const n of ['settings.json', 'tasks.json', 'devices.json', 'plans.json', 'schedules.json', 'transcript.json', 'cache.json', 'unread.json', 'later.json', 'notify.json', 'memory/items.json', 'souffleur/prompts.json']) put(data, n, '{"cut of');
  put(data, 'memory/projects.json', '{}'); // JSON, but not what belongs there
  const { createApp } = await import('../src/app.js');
  await createApp();
  assert.equal(damaged.length, 13);
  for (const d of damaged) assert.equal(fs.readFileSync(path.join(data, d.kept), 'utf8'), d.file.endsWith('projects.json') ? '{}' : '{"cut of');
  assert.deepEqual(readKept(path.join(data, 'none.json'), 7), 7);
  assert.equal(holdsList('x')({ x: [] }) && !holdsList('x')({}) && !holdsList('x')(null), true);
  assert.equal(damaged.length, 13);
});
