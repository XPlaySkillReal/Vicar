// Requests nobody means well with, or that arrive broken: Vicar refuses them
// and goes on. And access that is taken back ends at once.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import WebSocket from 'ws';
import { cleanUp, herdrWorld, startVicar, until, PASSWORD } from './app-helpers.js';

const world = herdrWorld();
let v;

before(async () => {
  v = await startVicar(world);
  await v.signIn();
});
after(async () => {
  await v.stop();
  await cleanUp(world);
});

const alive = async () => assert.equal((await fetch(`${v.url}/api/status`)).status, 200);
const raw = (text) =>
  new Promise((resolve) => {
    const s = net.connect(new URL(v.url).port, '127.0.0.1', () => s.write(text));
    let out = '';
    s.on('data', (d) => (out += d));
    s.on('error', () => {});
    s.on('close', () => resolve(out));
    setTimeout(() => s.destroy(), 500);
  });
const socket = async (headers) => {
  const ws = new WebSocket(`${v.url.replace('http', 'ws')}/ws`, { headers });
  ws.on('error', () => {});
  ws.closed = new Promise((r) => ws.on('close', r));
  await new Promise((r, no) => (ws.on('open', r), ws.on('close', no)));
  return ws;
};
const phone = async () => {
  const { code } = (await v.api('POST', '/api/devices/pairing', {})).body;
  const res = await fetch(`${v.url}/api/devices/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Phone', platform: 'android' }) });
  return { authorization: `Bearer ${(await res.json()).token}` };
};

test('broken requests are answered or dropped, and Vicar goes on', async () => {
  for (const path of ['/%', '/%c0%af', '/api/%ff', '//', '/api/sessions/%E0%A4%A/prompt']) await raw(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
  await raw('GET // HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  await raw('GET /api/status HTTP/1.1\r\nHost: x\r\nCookie: vicar_session=%E0%A4%A\r\nConnection: close\r\n\r\n');
  await alive();
  for (const body of [null, 'text', 5, []]) assert.ok((await v.api('POST', '/api/questions/answer', body)).status < 500, JSON.stringify(body));
});

test('messages of a page that make no sense do not take Vicar down', async () => {
  const ws = await socket({ cookie: v.cookie() });
  for (const m of ['null', '5', '[]', '{', '{"type":"watch","session":5}', '{"type":"watch","session":{}}', '{"type":"seen"}', '{"type":"term.open","session":[],"cols":"x"}', '{"type":"held"}', '{"type":"confirm"}']) ws.send(m);
  ws.send(Buffer.from([1, 2, 3]));
  await new Promise((r) => setTimeout(r, 200));
  await alive();
  ws.close();
});

test('an answer without the question it is for, as an old page sends it, presses nothing', async () => {
  world.screens.set('w1:p1', ['Bash command', '', '  rm -rf build', '', 'Do you want to proceed?', '❯ 1. Yes', '  2. No', '', 'Esc to cancel'].join('\n'));
  world.status('w1:p1', 'blocked');
  const q = await until(async () => (await v.api('GET', '/api/bootstrap')).body.questions[0]);
  assert.ok(q.id);
  const res = await v.api('POST', '/api/questions/answer', { session: q.sessionId, option: 0 });
  assert.ok(res.status >= 400);
  assert.deepEqual(world.calls.filter(([m]) => m === 'agent.send_keys'), []);
});

test('a phone cannot pair another one; unpaired, its open connection ends', async () => {
  const headers = await phone();
  const again = await fetch(`${v.url}/api/devices/pairing`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(again.status, 403);
  const ws = await socket(headers);
  const { devices } = (await v.api('GET', '/api/bootstrap')).body;
  await v.api('DELETE', `/api/devices/${devices.at(-1).id}`);
  assert.equal(await ws.closed, 4401);
  assert.equal((await fetch(`${v.url}/api/bootstrap`, { headers })).status, 401);
});

test('signing out everywhere ends the other sign-ins, this one goes on', async () => {
  const login = await fetch(`${v.url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  const other = { cookie: login.headers.get('set-cookie').split(';')[0] };
  const headers = await phone();
  const ws = await socket(other);
  assert.equal((await v.api('POST', '/api/logout-everywhere', { phones: true })).status, 200);
  assert.equal(await ws.closed, 4401);
  for (const h of [other, headers]) assert.equal((await fetch(`${v.url}/api/bootstrap`, { headers: h })).status, 401);
  assert.equal((await v.api('GET', '/api/bootstrap')).status, 200);
});

test('guessing the password in parallel is stopped like guessing in a row', async () => {
  const guess = (i) => fetch(`${v.url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: `wrong guess ${i}` }) }).then((r) => r.status);
  const got = await Promise.all(Array.from({ length: 20 }, (_, i) => guess(i)));
  assert.ok(got.filter((s) => s === 429).length >= 10, got.join(' '));
  await alive();
});
