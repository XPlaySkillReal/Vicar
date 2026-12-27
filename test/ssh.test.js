// SshTransport against an in-process ssh2 server with throwaway keys. The
// server forwards streamlocal channels to the socket of a Vicar host, the way
// OpenSSH does.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import ssh2 from 'ssh2';
import { tempDir } from './helpers.js';
import { SshTransport, HostKeyError } from '../src/fleet/transports.js';
import { HostClient } from '../src/fleet/host-client.js';
import { Machine } from '../src/fleet/machine.js';
import { sha256Fingerprint } from '../src/crypto.js';
import { newKeyPair } from '../src/fleet/keypair.js';

const { Server, utils } = ssh2;
const dir = tempDir();
const hostSock = path.join(dir, 'host.sock');
let up = true; // whether a host runs over there
const hostKey = newKeyPair();
const userKey = newKeyPair();
const userPub = utils.parseKey(userKey.public);
const hostFingerprint = sha256Fingerprint(utils.parseKey(hostKey.private).getPublicSSH());

function startSsh() {
  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.username !== 'dev') return ctx.reject();
      if (ctx.method === 'password' && ctx.password === 'letmein-123') return ctx.accept();
      if (ctx.method === 'publickey' && ctx.key.algo === userPub.type && ctx.key.data.equals(userPub.getPublicSSH())) {
        if (!ctx.signature) return ctx.accept();
        if (userPub.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) return ctx.accept();
      }
      ctx.reject(['password', 'publickey']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec();
          // The script that looks for the host's socket.
          if (info.command.includes('host.sock')) stream.write(`Welcome!\n${JSON.stringify({ socket: hostSock, up })}\n`);
          stream.exit(0);
          stream.end();
        });
      });
      client.on('openssh.streamlocal', (accept, reject, info) => {
        if (info.socketPath !== hostSock) return reject();
        const channel = accept();
        const sock = net.createConnection(hostSock);
        channel.pipe(sock).pipe(channel);
        sock.on('error', () => channel.end());
      });
    });
    client.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/** Just enough of a host: it says hello, with one thread. */
async function fakeHost() {
  fs.rmSync(hostSock, { force: true });
  const open = new Set();
  const server = net.createServer((sock) => {
    open.add(sock);
    sock.on('error', () => {});
    sock.on('data', (d) => {
      for (const line of String(d).split('\n').filter(Boolean)) {
        const { id, method } = JSON.parse(line);
        sock.write(`${JSON.stringify({ id, result: method === 'hello' ? { version: 'test', threads: [{ id: 't_1', status: 'idle' }], limits: [] } : true })}\n`);
      }
    });
  });
  await new Promise((r) => server.listen(hostSock, r));
  const drop = () => open.forEach((s) => s.destroy());
  return { drop, close: () => (drop(), server.close()) };
}

test('SSH transport: host key trust, key and password auth, the host over streamlocal', async () => {
  const host = await fakeHost();
  const hello = async (t) => (await new HostClient(await t.open()).call('hello')).version;
  const server = await startSsh();
  const port = server.address().port;
  const base = { host: '127.0.0.1', port, username: 'dev' };
  try {
    // Unknown host key: refused, and the fingerprint is reported for the user to confirm.
    const first = new SshTransport({ ...base, auth: { type: 'password', password: 'letmein-123' } });
    await assert.rejects(first.connect(), (err) => err instanceof HostKeyError && err.code === 'HOSTKEY_UNTRUSTED' && err.fingerprint === hostFingerprint);

    // A different pinned key: refused as a mismatch.
    const wrong = new SshTransport({ ...base, hostKey: 'SHA256:' + 'A'.repeat(43), auth: { type: 'password', password: 'letmein-123' } });
    await assert.rejects(wrong.connect(), (err) => err.code === 'HOSTKEY_MISMATCH');

    // Trusted + password.
    const pw = new SshTransport({ ...base, hostKey: hostFingerprint, auth: { type: 'password', password: 'letmein-123' } });
    await pw.connect();
    assert.equal(await hello(pw), 'test');
    assert.equal(pw.socketPath, hostSock);
    up = false;
    await assert.rejects(pw.open(), (err) => err.code === 'NO_HOST');
    up = true;
    pw.close();

    // Trusted + a Vicar key resolved from the vault.
    const vk = new SshTransport({ ...base, hostKey: hostFingerprint, auth: { type: 'vicar-key', keyName: 'default' } }, { resolveKey: () => ({ privateKey: userKey.private }) });
    await vk.connect();
    assert.equal(await hello(vk), 'test');
    vk.close();

    // Wrong password.
    const bad = new SshTransport({ ...base, hostKey: hostFingerprint, auth: { type: 'password', password: 'nope' } });
    await assert.rejects(bad.connect(), /authentication failed/);
  } finally {
    server.close();
    host.close();
  }
});

test('SSH transport: a connection reset during the handshake is one rejected connect, not a crash', async () => {
  // ssh2 reports this twice ("read ECONNRESET", then "Connection lost before
  // handshake"); the second error once had no listener and ended the process.
  const srv = net.createServer((s) => setTimeout(() => s.resetAndDestroy(), 100)).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  try {
    const t = new SshTransport({ host: '127.0.0.1', port: srv.address().port, username: 'x', auth: { type: 'password', password: 'y' } });
    await assert.rejects(t.connect(), /ECONNRESET|Connection lost/);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(uncaught, []);
  } finally {
    process.off('uncaughtException', onUncaught);
    srv.close();
  }
});

test('a new key can be read back, also when ssh2 first writes one that cannot', () => {
  const good = newKeyPair('vicar@test');
  assert.match(good.public, /^ssh-ed25519 \S+ vicar@test/);
  const made = [{ private: '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n', public: '' }, good];
  assert.equal(newKeyPair('', () => made.shift()), good);
});

test('a server over SSH: online with its threads, "missing" without the app, and back by itself', async () => {
  const host = await fakeHost();
  const server = await startSsh();
  const m = new Machine({ id: 'box', label: 'box', kind: 'ssh', host: '127.0.0.1', port: server.address().port, username: 'dev', hostKey: hostFingerprint, auth: { type: 'password', password: 'letmein-123' } });
  const is = (status) => (m.status === status ? null : new Promise((r) => m.on('status', () => m.status === status && r())));
  try {
    up = false;
    m.start();
    await is('missing');
    up = true;
    m.kick();
    await is('online');
    assert.deepEqual([...m.threads.keys()], ['t_1']);
    host.drop();
    await is('offline');
    assert.deepEqual([...m.threads.keys()], ['t_1'], 'its threads stay in sight');
    m.kick();
    await is('online');
  } finally {
    m.stop();
    server.close();
    host.close();
  }
});
