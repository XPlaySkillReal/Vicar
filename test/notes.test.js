// The second brain: notes that cost nothing until they are opened.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = (process.env.VICAR_DATA_DIR = tempDir('vicar-notes-'));
const { Notes, cleanTitle } = await import('../src/memory/notes.js');
const { parseCli } = await import('../src/orchestrator/cli.js');
const make = (name) => new Notes(path.join(dir, name));

test('write, add, replace and delete; the old text stays in the trash', () => {
  const n = make('a');
  assert.equal(n.write('Backup server', 'Runs at night, see [[Network]].').created, true);
  n.write('backup SERVER', '## Restore\nWith the script.');
  assert.match(n.get('Backup server').text, /night[\s\S]*Restore/);
  assert.equal(fs.readdirSync(n.dir).filter((f) => f.endsWith('.md')).length, 1);
  n.write('Backup server', 'New.', { replace: true });
  assert.equal(n.get('Backup server').text, 'New.\n');
  assert.equal(n.remove('Backup server'), true);
  assert.equal(n.get('Backup server'), null);
  assert.equal(fs.readdirSync(path.join(n.dir, '.trash')).length, 2);
  assert.throws(() => n.write('Keys', 'password: hunter2hunter2'), /secret/);
  assert.throws(() => n.write('', 'x'));
});

test('a title never leaves the folder', () => {
  const n = make('b');
  const { title } = n.write('../../etc/passwd', 'x');
  assert.equal(path.dirname(n.file(title)), n.dir);
  assert.equal(cleanTitle('..'), '');
  assert.equal(n.get('../b/etc'), null);
});

test('search gives a line each, opening one a page, a section, and what links to it', () => {
  const n = make('c');
  n.write('Network', 'The router is in the cellar.');
  n.write('Backup', `Goes over the [[Network|net]].\n\n${'word '.repeat(700)}\n\n## Restore\nRun the script.\n\n### Check\nCompare.\n\n## Costs\nNone.`);
  const found = n.search('where is the router');
  assert.deepEqual(found, ['note "Network": The router is in the cellar.']);
  assert.match(n.open('network'), /cellar[\s\S]*Linked from: Backup/);
  const page = n.open('Backup');
  assert.ok(page.length < 2900);
  assert.match(page, /more characters: recall "Backup" --from 2500.*Restore; Check; Costs/);
  assert.match(n.open('Backup', 2500), /Compare/);
  const part = n.open('[[Backup#restore]]');
  assert.match(part, /script[\s\S]*Compare/);
  assert.doesNotMatch(part, /None/);
  assert.match(n.open('Backup#Nope'), /Sections: Restore/);
  assert.equal(n.open('something else'), null);
});

test('files written elsewhere count, and a hint names a title once', () => {
  const n = make('d');
  fs.writeFileSync(path.join(n.dir, 'Printer setup.md'), 'Duplex is off.');
  assert.equal(n.search('duplex').length, 1);
  assert.equal(n.hint('good morning', { fresh: true }), null);
  assert.match(n.hint('the printer setup is broken'), /"Printer setup"/);
  assert.equal(n.hint('the printer setup again'), null);
  assert.match(n.hint('the printer setup', { fresh: true }), /Printer/);
});

test('the commands', () => {
  assert.deepEqual(parseCli(['note', 'Backup', '-', '--replace'], 'text').args, { title: 'Backup', text: 'text', replace: true });
  assert.deepEqual(parseCli(['recall', 'Backup', '--from', '2500']).args, { query: 'Backup', from: 2500 });
  assert.equal(parseCli(['remember', 'fact', 'x']).args.kind, 'fact');
});
