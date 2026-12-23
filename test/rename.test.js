// A session's new name from its agent's last reply.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanUp, dir, herdrWorld, startVicar } from './app-helpers.js';

const world = herdrWorld();
world.handlers['agent.rename'] = (params) => {
  world.calls.push(['agent.rename', params]);
  const a = world.agents.find((x) => x.pane_id === params.target);
  a.name = params.name;
  return { agent: a };
};
const line = '─'.repeat(40);
world.screens.set('w1:p1', `❯ Hi\n\n● Hello from Claude.\n\n${line}\n❯ \n${line}\n`);
const renames = () => world.calls.filter(([m]) => m === 'agent.rename').map(([, p]) => p);
const rename = (pane) => v.api('POST', `/api/sessions/${encodeURIComponent(`local/${pane}`)}/rename`, {});

// Stands in for `claude -p`: keeps what it was asked, answers with answer.json.
const bin = path.join(dir, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\ncat > '${dir}/asked.json'\ncat '${dir}/answer.json'\n`, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;
const answer = (name) => fs.writeFileSync(path.join(dir, 'answer.json'), JSON.stringify({ type: 'result', is_error: false, structured_output: { name } }));

let v;
let mod;
before(async () => {
  v = await startVicar(world);
  mod = await import('../src/herdr/rename.js');
  await v.signIn();
});
after(async () => {
  await v.stop();
  await cleanUp(world);
});

test('names herdr accepts', () => {
  assert.equal(mod.toName('Größe der Übersicht'), 'groesse-der-uebersicht');
  assert.equal(mod.toName('2. Café-Menü!'), 'cafe-menue');
  assert.equal(mod.toName('one two three four five six seven eight'), 'one-two-three-four-five-six');
  assert.equal(mod.toName('x'.repeat(40)).length, 32);
  assert.equal(mod.toName('!?'), '');
  assert.equal(mod.freeName('login', new Set(['login', 'login-2'])), 'login-3');
  const long = 'a'.repeat(32);
  assert.match(mod.freeName(long, new Set([long])), /^a{30}-2$/);
});

test('the last reply goes to the model, its answer becomes the name', async () => {
  world.screens.set('w1:p2', '› Old question\n\n• Old answer.\n\n› Fix the login\n\n• The login redirect works again.\n\n› \n');
  answer('Login Redirect');
  const res = await rename('w1:p2');
  assert.deepEqual([res.status, res.body], [200, { name: 'login-redirect' }]);
  assert.deepEqual(renames(), [{ target: 'w1:p2', name: 'login-redirect' }]);
  const asked = JSON.parse(fs.readFileSync(path.join(dir, 'asked.json'), 'utf8'));
  assert.match(asked.last_reply, /login redirect works again/);
  assert.doesNotMatch(asked.last_reply, /Old answer/);
  assert.match(JSON.stringify((await v.api('GET', '/api/bootstrap')).body.fleet), /login-redirect/);
});

test('its own name again changes nothing; one another session has gets a number', async () => {
  const n = renames().length;
  assert.equal((await rename('w1:p2')).body.name, 'login-redirect');
  assert.equal(renames().length, n);
  assert.equal((await rename('w1:p1')).body.name, 'login-redirect-2');
});

test('without a reply, a usable answer or a session the name stays', async () => {
  const n = renames().length;
  answer('Codex');
  assert.equal((await rename('w1:p2')).status, 409, 'only the agent');
  fs.writeFileSync(path.join(dir, 'answer.json'), 'broken');
  assert.equal((await rename('w1:p2')).status, 409);
  answer('something');
  world.screens.set('w1:p2', '');
  assert.equal((await rename('w1:p2')).status, 409, 'no reply');
  assert.equal((await rename('w9:p9')).status, 404);
  assert.equal(renames().length, n);
});
