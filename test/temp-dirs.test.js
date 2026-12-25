// Test runs leave nothing behind in the temporary folder, however they end.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { endWithTest, sweepTempDirs, tempDir } from './helpers.js';

const helpers = new URL('./helpers.js', import.meta.url).href;

/** Run a script that makes a folder with a file in it, in a temporary folder of its own. */
function run(root, rest) {
  const code = `
    const { tempDir, endWithTest } = await import(${JSON.stringify(helpers)});
    const fs = await import('node:fs');
    const { spawn } = await import('node:child_process');
    const dir = tempDir();
    fs.mkdirSync(dir + '/data');
    fs.writeFileSync(dir + '/data/model.part', 'x');
    ${rest}`;
  return endWithTest(spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, TMPDIR: root }, stdio: ['ignore', 'pipe', 'ignore'] }));
}
const ended = (p) => new Promise((r) => p.on('exit', (code, signal) => r({ code, signal })));
const ready = (p) => new Promise((r) => p.stdout.once('data', (d) => r(String(d))));
const WAIT = "setInterval(() => {}, 1000); console.log('ready');";

test('the folder goes at the end, after an error and after a failed promise', async () => {
  for (const [rest, code] of [['', 0], ["throw new Error('failed');", 1], ["Promise.reject(new Error('failed')); setInterval(() => {}, 1000);", 1]]) {
    const root = tempDir();
    assert.equal((await ended(run(root, rest))).code, code);
    assert.deepEqual(fs.readdirSync(root), [], rest);
  }
});

test('the folder goes when the run is aborted, with the child that writes into it', async () => {
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    const root = tempDir();
    const p = run(root, `const c = endWithTest(spawn('sh', ['-c', 'while :; do echo x > "$0/data/$$"; sleep 0.01; done', dir])); setInterval(() => {}, 1000); console.log(c.pid);`);
    const child = Number(await ready(p));
    const end = ended(p);
    p.kill(sig);
    p.kill(sig); // Ctrl+C reaches the runner and the file, and the runner passes it on
    assert.equal((await end).code, code);
    assert.deepEqual(fs.readdirSync(root), [], sig);
    // Gone, or a zombie that nobody has collected yet.
    const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(child)], { encoding: 'utf8' });
    assert.match(stdout.trim(), /^(Z.*)?$/);
  }
});

test('a killed run is cleaned up by a later one; running and foreign folders stay', async () => {
  const root = tempDir();
  const dead = run(root, WAIT);
  const alive = run(root, WAIT);
  await Promise.all([ready(dead), ready(alive)]);
  const end = ended(dead);
  dead.kill('SIGKILL');
  await end;
  fs.mkdirSync(path.join(root, 'vicar-backup-20261225'));
  const left = () => fs.readdirSync(root).map((n) => (n.includes(`-${dead.pid}-`) ? 'dead' : n.includes(`-${alive.pid}-`) ? 'alive' : n)).sort();
  assert.deepEqual(left(), ['alive', 'dead', 'vicar-backup-20261225']);
  sweepTempDirs(root);
  assert.equal(left().length, 3, 'too young to be sure');
  sweepTempDirs(root, -1000);
  assert.deepEqual(left(), ['alive', 'vicar-backup-20261225']);
  const over = ended(alive);
  alive.kill();
  await over;
  assert.deepEqual(left(), ['vicar-backup-20261225']);
});
