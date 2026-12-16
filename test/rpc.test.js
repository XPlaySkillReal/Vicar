import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Duplex } from 'node:stream';
import path from 'node:path';
import { tempDir, fakeHerdr } from './helpers.js';
import { herdrRequest, herdrSubscribe, normalizeEventName, HerdrError } from '../src/herdr/rpc.js';
import { pickSocketPath } from '../src/herdr/transports.js';
import { shWrap } from '../src/shell.js';

const sock = path.join(tempDir(), 'herdr.sock');
const open = () => net.createConnection(sock);

test('request/response and errors over the herdr socket', async () => {
  const herdr = await fakeHerdr(sock, {
    ping: () => ({ type: 'pong', version: '0.9.5' }),
    'pane.read': () => {
      throw { code: 'invalid_request', message: 'bad source' };
    },
  });
  try {
    assert.deepEqual(await herdrRequest(open, 'ping'), { type: 'pong', version: '0.9.5' });
    await assert.rejects(herdrRequest(open, 'pane.read', { source: 'nope' }), (err) => err instanceof HerdrError && err.code === 'invalid_request');
    await assert.rejects(herdrRequest(open, 'nope.method'), /unknown method/);
  } finally {
    await herdr.close();
  }
});

test('subscriptions deliver normalized events', async () => {
  const herdr = await fakeHerdr(sock, {});
  try {
    const got = [];
    const sub = await herdrSubscribe(open, [{ type: 'pane.agent_status_changed', pane_id: 'w1:p1' }], (name, data) => got.push({ name, data }));
    herdr.emit('pane.agent_status_changed', { pane_id: 'w1:p1', agent_status: 'working' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(got.length, 1);
    assert.equal(got[0].name, 'pane_agent_status_changed');
    assert.equal(got[0].data.agent_status, 'working');
    assert.equal(normalizeEventName('pane.updated'), 'pane_updated');
    sub.close();
  } finally {
    await herdr.close();
  }
});

test('socket discovery picks the right herdr session', () => {
  const out = JSON.stringify({
    sessions: [
      { name: 'default', default: true, running: true, socket_path: '/home/a/.config/herdr/herdr.sock' },
      { name: 'work', running: true, socket_path: '/home/a/.config/herdr/sessions/work/herdr.sock' },
      { name: 'old', running: false, socket_path: '/x' },
    ],
  });
  assert.equal(pickSocketPath('motd line\n' + out, null), '/home/a/.config/herdr/herdr.sock');
  assert.equal(pickSocketPath(out, 'work'), '/home/a/.config/herdr/sessions/work/herdr.sock');
  assert.throws(() => pickSocketPath(out, 'old'), /not running/);
  assert.throws(() => pickSocketPath(out, 'nope'), /not found/);
  assert.equal(pickSocketPath('{"home":"/home/b"}', null), '/home/b/.config/herdr/herdr.sock');
  assert.throws(() => pickSocketPath('bash: herdr: not found', null), /Could not find herdr/);
});

test('shell wrapping survives single quotes', () => {
  assert.equal(shWrap("echo 'hi'"), `sh -c 'echo '\\''hi'\\'''`);
});

test('a character split between two chunks stays whole', async () => {
  const bytes = Buffer.from(JSON.stringify({ result: { text: 'Prüfung läuft ✓' } }) + '\n');
  const cut = bytes.indexOf(Buffer.from('ü')) + 1; // inside the two bytes of "ü"
  const split = async () =>
    new Duplex({
      read() {},
      write(chunk, enc, done) {
        done();
        this.push(bytes.subarray(0, cut));
        setImmediate(() => this.push(bytes.subarray(cut)));
      },
    });
  assert.deepEqual(await herdrRequest(split, 'pane.read'), { text: 'Prüfung läuft ✓' });
});
