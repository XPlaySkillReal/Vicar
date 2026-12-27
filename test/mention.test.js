// "@" in a message box: finding files, and what a thread gives along.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = tempDir();
Object.assign(process.env, { VICAR_DATA_DIR: path.join(dir, 'data'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
const { ProjectFiles, rankFiles } = await import('../src/fleet/files.js');
const { LocalTransport } = await import('../src/fleet/transports.js');
const { conversationText, fileMention, mentionAt, saidBefore } = await import('../web/js/mention.js');

test('the files of a project: new ones too, ignored ones not, below the folder', async () => {
  const transport = new LocalTransport();
  let asked = 0;
  const machine = { id: 'm', exec: (s) => (asked++, transport.exec(s)) };
  const write = (f) => (fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }), fs.writeFileSync(path.join(dir, f), 'x'));
  for (const f of ['p/src/app.js', 'p/src/a file.js', 'p/node_modules/x.js', 'p/docs/app/x.md', 'plain/a/one.txt', 'plain/node_modules/two.txt', 'plain/.git-not/three.txt']) write(f);
  fs.writeFileSync(path.join(dir, 'p/.gitignore'), 'node_modules\n');
  execFileSync('git', ['-C', path.join(dir, 'p'), 'init', '-q']);
  let now = 0;
  const files = new ProjectFiles({ now: () => now });
  assert.deepEqual(await files.find(machine, path.join(dir, 'p'), 'APP'), ['src/app.js', 'docs/app/x.md']);
  assert.deepEqual(await files.find(machine, path.join(dir, 'p'), 'x.js'), []);
  assert.equal(asked, 1, 'kept for a moment');
  now = 60_000;
  assert.deepEqual(await files.find(machine, path.join(dir, 'p/src'), 'file'), ['a file.js']);
  assert.deepEqual(await files.find(machine, path.join(dir, 'plain'), ''), ['a/one.txt']);
  await assert.rejects(files.find(machine, path.join(dir, 'gone'), ''), /is not there/);
  assert.deepEqual(rankFiles(['lib/x/tapp.js', 'app/z.js', 'src/deep/app.js', 'app.js'], 'app'), ['app.js', 'src/deep/app.js', 'lib/x/tapp.js', 'app/z.js']);
});

test('where an "@" counts, and how a path is written', () => {
  assert.deepEqual(mentionAt('look at @src/a and', 14), { from: 8, query: 'src/a' });
  assert.deepEqual(mentionAt('@', 1), { from: 0, query: '' });
  for (const text of ['me@example.com', '@a b', 'x']) assert.equal(mentionAt(text, text.length), null, text);
  assert.deepEqual([fileMention('a/b.js'), fileMention('a b.js')], ['@a/b.js', '@"a b.js"']);
});

test('a conversation as a file, and what you said before', () => {
  const items = [{ type: 'user', text: 'one\nAttached files: /x', show: 'one' }, { type: 'tool', title: 'ls' }, { type: 'text', text: 'yes' }, { type: 'user', text: 'one', source: 'user' }, { type: 'user', text: 'task', source: 'orchestrator' }, { type: 'user', text: 'two' }];
  assert.deepEqual(saidBefore(items), ['one', 'two']);
  const text = conversationText({ title: 'Fix', agent: 'claude', cwd: '/shop' }, items);
  assert.match(text, /^# Fix\n[\s\S]*## User\n\none\n\n## claude\n\nyes/);
  assert.equal(conversationText({ title: 'x' }, []), null);
});
