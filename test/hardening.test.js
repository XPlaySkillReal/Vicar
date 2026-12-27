// Requests nobody means well with, or that arrive broken: Vicar refuses them
// and goes on. And access that is taken back ends at once.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import WebSocket from 'ws';
import { cleanUp, fakeWorld, startVicar, until, PASSWORD } from './app-helpers.js';

const { clientKey, clientOf, hostAllowed } = await import('../src/http/http.js');
const { sessionCookie } = await import('../src/auth.js');
let world;
let v;

before(async () => {
  world = await fakeWorld();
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
  for (const path of ['/%', '/%c0%af', '/api/%ff', '//', '/api/threads/%E0%A4%A/send']) await raw(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
  await raw('GET // HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  await raw('GET /api/status HTTP/1.1\r\nHost: x\r\nCookie: vicar_session=%E0%A4%A\r\nConnection: close\r\n\r\n');
  await alive();
  for (const body of [null, 'text', 5, []]) assert.ok((await v.api('POST', '/api/questions/answer', body)).status < 500, JSON.stringify(body));
});

test('messages of a page that make no sense do not take Vicar down', async () => {
  const ws = await socket({ cookie: v.cookie() });
  for (const m of ['null', '5', '[]', '{', '{"type":"watch","id":5}', '{"type":"watch","id":{}}', '{"type":"seen"}', '{"type":"unwatch","id":[]}', '{"type":"held"}', '{"type":"confirm"}']) ws.send(m);
  ws.send(Buffer.from([1, 2, 3]));
  await new Promise((r) => setTimeout(r, 200));
  await alive();
  ws.close();
});

test('an answer without the question it is for allows nothing', async () => {
  const session = await world.thread({ text: 'approve' });
  const [ask] = await until(() => world.get(session).asks.size && world.get(session).summary().asks);
  await until(async () => JSON.stringify((await v.api('GET', '/api/bootstrap')).body.fleet).includes(ask.id));
  for (const id of [undefined, 'q_old']) assert.ok((await v.api('POST', '/api/questions/answer', { session, option: 0, id })).status >= 400);
  assert.equal(world.get(session).summary().asks.length, 1);
  assert.equal((await v.api('POST', '/api/questions/answer', { session, option: 0, id: ask.id })).status, 200);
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

test('a phone nobody used for three months has to pair again', async () => {
  const headers = await phone();
  const ok = async () => (await fetch(`${v.url}/api/bootstrap`, { headers })).status;
  assert.equal(await ok(), 200);
  const real = Date.now;
  Date.now = () => real() + 91 * 24 * 3600 * 1000;
  try {
    assert.equal(await ok(), 401);
  } finally {
    Date.now = real;
  }
  assert.equal(await ok(), 401, 'for good');
});

test('guessing the password in parallel is stopped like guessing in a row', async () => {
  const guess = (i) => fetch(`${v.url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: `wrong guess ${i}` }) }).then((r) => r.status);
  const got = await Promise.all(Array.from({ length: 20 }, (_, i) => guess(i)));
  assert.ok(got.filter((s) => s === 429).length >= 10, got.join(' '));
  await alive();
});

test('who a request comes from: a proxy is believed only when it is named', () => {
  const req = (remoteAddress, headers = {}, encrypted = false) => ({ socket: { remoteAddress, encrypted }, headers });
  const said = { 'x-forwarded-for': '6.6.6.6, 203.0.113.9, 10.0.0.2', 'x-forwarded-proto': 'https' };
  assert.deepEqual(clientOf(req('::ffff:10.0.0.1', said), []), { ip: '10.0.0.1', secure: false });
  assert.deepEqual(clientOf(req('::ffff:10.0.0.1', said), ['10.0.0.1', '10.0.0.2']), { ip: '203.0.113.9', secure: true });
  assert.deepEqual(clientOf(req('10.0.0.1', { 'x-forwarded-for': 'rubbish' }), ['10.0.0.1']), { ip: '10.0.0.1', secure: false });
  assert.equal(clientKey('2001:DB8::1'), clientKey('2001:db8:0:0:ffff::2'));
  assert.notEqual(clientKey('2001:db8:0:1::1'), clientKey('2001:db8::1'));
  assert.equal(clientKey('::ffff:192.0.2.1'), '192.0.2.1');
  assert.equal(sessionCookie(true), '__Host-vicar_session');
});

test('with a list of names, a web site cannot point its own name at Vicar', async () => {
  const host = (h, names = ['vicar.example.com']) => hostAllowed({ headers: { host: h } }, names);
  for (const ok of ['vicar.example.com', 'VICAR.example.com:3077', '192.168.0.10:3077', '[::1]:3077', 'localhost']) assert.ok(host(ok), ok);
  for (const no of ['evil.example', 'vicar.example.com.evil.example', '', undefined]) assert.ok(!host(no), String(no));
  assert.ok(host('evil.example', []), 'no list, any name');
  process.env.VICAR_ALLOWED_HOSTS = 'vicar.example.com';
  try {
    assert.match(await raw('GET /api/status HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n'), /^HTTP\/1.1 421/);
    await alive();
  } finally {
    delete process.env.VICAR_ALLOWED_HOSTS;
  }
});
