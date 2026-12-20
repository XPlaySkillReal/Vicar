import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = dir;
const { Devices } = await import('../src/devices.js');
const { Notifier } = await import('../src/notify.js');
const { pairLink } = await import('../src/phone.js');

/** A response that records what an event stream writes. */
function fakeStream() {
  const res = new EventEmitter();
  res.chunks = [];
  res.writeHead = (status, headers) => Object.assign(res, { status, headers });
  res.write = (s) => res.chunks.push(s);
  res.end = () => res.emit('close');
  res.events = () => res.chunks.filter((c) => c.startsWith('id:')).map((c) => JSON.parse(c.split('\ndata: ')[1]));
  const req = { socket: { setKeepAlive() {}, setNoDelay() {}, setTimeout() {} } };
  return { req, res };
}

test('pairing codes work once; the token is checked against a stored hash only', () => {
  const file = path.join(dir, 'devices-a.json');
  const devices = new Devices(file);
  const { code } = devices.newPairingCode();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(devices.consumeCode(code.toLowerCase().replace('-', ' ')), true, 'case and separators do not matter');
  assert.equal(devices.consumeCode(code), false, 'a code is used up');
  assert.equal(devices.consumeCode('ABCD-EFGH'), false);

  const { device, token } = devices.add({ name: 'Pixel', platform: 'android' });
  assert.equal(devices.verify(token)?.id, device.id);
  assert.equal(devices.verify(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A')), null);
  assert.equal(devices.verify('vd1_000000000000_' + 'x'.repeat(43)), null);
  assert.equal(devices.verify(undefined), null);
  const stored = fs.readFileSync(file, 'utf8');
  // The whole secret: base64url may contain "_" itself.
  const secret = /^vd1_[a-f0-9]{12}_(.+)$/.exec(token)[1];
  assert.equal(secret.length, 43);
  assert.ok(!stored.includes(secret), 'the secret is not written');
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');

  // A reload sees the phone; removing it locks the token out.
  const again = new Devices(file);
  assert.equal(again.verify(token)?.name, 'Pixel');
  assert.equal(again.remove(device.id), true);
  assert.equal(again.verify(token), null);
});

test('the event stream: hello with what is open, filtered events, clears, replay after a reconnect', () => {
  const devices = new Devices(path.join(dir, 'devices-c.json'));
  const notifier = new Notifier({ devices });
  const { device } = devices.add({ name: 'Phone', platform: 'android' });

  const question = notifier.send({ kind: 'attention', key: 'q:local/w1:p1', title: 'Claude needs your answer', body: 'Run ls?', actions: [{ label: 'Yes' }] });
  const a = fakeStream();
  notifier.attach(device, a.req, a.res, { since: 0, heartbeat: 60 });
  assert.equal(a.res.status, 200);
  assert.match(a.res.headers['content-type'], /text\/event-stream/);
  let evs = a.res.events();
  assert.equal(evs[0].type, 'hello');
  assert.deepEqual(evs[0].open, ['q:local/w1:p1']);
  assert.equal(evs[1].id, question.id, 'a first start gets what still waits for an answer');

  notifier.send({ kind: 'agents', key: 'a:x', title: 'off by default' });
  notifier.send({ kind: 'tasks', key: 't:1', title: 'Task done' });
  notifier.clear('q:local/w1:p1');
  notifier.clear('q:local/w1:p1'); // only once
  evs = a.res.events();
  assert.deepEqual(evs.slice(2).map((e) => [e.type, e.key]), [['notify', 't:1'], ['clear', 'q:local/w1:p1']]);
  const lastSeen = evs.at(-1).id;

  devices.setNotify(device.id, { agents: true, whileOpen: true });
  notifier.deviceChanged(device.id);
  const changed = a.res.events().at(-1);
  assert.equal(changed.type, 'device', 'the phone learns its new settings');
  assert.equal(changed.device.notify.whileOpen, true);
  notifier.send({ kind: 'agents', key: 'a:y', title: 'now wanted' });
  assert.equal(a.res.events().at(-1).key, 'a:y');

  // Gone for a while: the stream closes, things happen, it comes back.
  a.res.emit('close');
  assert.deepEqual(notifier.connected(), {});
  notifier.send({ kind: 'replies', key: 'r:1', title: 'not wanted' });
  notifier.send({ kind: 'tasks', key: 't:2', title: 'Another task' });
  const b = fakeStream();
  notifier.attach(device, b.req, b.res, { since: lastSeen });
  assert.deepEqual(b.res.events().slice(1).map((e) => e.key), ['a:y', 't:2']);
  assert.deepEqual(notifier.connected(), { [device.id]: 1 });

  // A test reaches only that phone; unpairing ends its stream.
  assert.equal(notifier.test(device.id, { title: 'Vicar', body: 'hi' }), true);
  assert.equal(notifier.test('nobody', { title: 'Vicar', body: 'hi' }), false);
  devices.remove(device.id);
  assert.deepEqual(notifier.connected(), {});
});

test('the QR link: an address Vicar serves, the code in the fragment, the fingerprint only with TLS', () => {
  assert.equal(pairLink('https://192.168.0.10:3077', 'ABCD-EF23', 'ab'.repeat(32)), `https://192.168.0.10:3077/pair.html#c=ABCD-EF23&fp=${'ab'.repeat(32)}`);
  assert.equal(pairLink('http://vicar.lan:3077/', 'ABCD-EF23', 'ab'.repeat(32)), 'http://vicar.lan:3077/pair.html#c=ABCD-EF23');
  for (const bad of ['ftp://x', 'https://x/other', 'javascript:alert(1)', 'not a url', '']) assert.throws(() => pairLink(bad, 'ABCD-EF23', null), /address/);
  assert.throws(() => pairLink('https://x', 'nope', null), /Invalid code/);
});
