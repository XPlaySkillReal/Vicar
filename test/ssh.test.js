// SshTransport against an in-process ssh2 server with throwaway keys. The
// server forwards streamlocal channels to a fake herdr socket, the same way
// OpenSSH does for `herdr --remote`.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import ssh2 from 'ssh2';
import { tempDir, fakeHerdr } from './helpers.js';
import { SshTransport, HostKeyError } from '../src/herdr/transports.js';
import { LiveTerminal } from '../src/herdr/terminal.js';
import { herdrRequest } from '../src/herdr/rpc.js';
import { sha256Fingerprint } from '../src/crypto.js';
import { newKeyPair } from '../src/herdr/keypair.js';

const { Server, utils } = ssh2;
const dir = tempDir();
const herdrSock = path.join(dir, 'herdr.sock');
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
          // A session's live terminal: really run it.
          if (info.command.includes('terminal session control')) {
            const child = spawn('sh', ['-c', info.command], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
            stream.pipe(child.stdin);
            child.stdout.pipe(stream, { end: false });
            child.stderr.pipe(stream.stderr, { end: false });
            child.on('close', (code) => {
              stream.exit(code ?? 1);
              stream.end();
            });
            return;
          }
          // Answer the discovery script like `herdr session list --json`.
          if (info.command.includes('session list --json')) {
            stream.write(JSON.stringify({ sessions: [{ name: 'default', default: true, running: true, socket_path: herdrSock }] }) + '\n');
          }
          stream.exit(0);
          stream.end();
        });
      });
      client.on('openssh.streamlocal', (accept, reject, info) => {
        if (info.socketPath !== herdrSock) return reject();
        const channel = accept();
        const sock = net.createConnection(herdrSock);
        channel.pipe(sock).pipe(channel);
        sock.on('error', () => channel.end());
      });
    });
    client.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('SSH transport: host key trust, key and password auth, herdr over streamlocal', async () => {
  const herdr = await fakeHerdr(herdrSock, { ping: () => ({ type: 'pong', version: 'test' }) });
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
    assert.equal(pw.socketPath, herdrSock);
    assert.deepEqual(await herdrRequest(() => pw.open(), 'ping'), { type: 'pong', version: 'test' });
    pw.close();

    // Trusted + a Vicar key resolved from the vault.
    const vk = new SshTransport({ ...base, hostKey: hostFingerprint, auth: { type: 'vicar-key', keyName: 'default' } }, { resolveKey: () => ({ privateKey: userKey.private }) });
    await vk.connect();
    assert.equal((await herdrRequest(() => vk.open(), 'ping')).type, 'pong');
    vk.close();

    // Wrong password.
    const bad = new SshTransport({ ...base, hostKey: hostFingerprint, auth: { type: 'password', password: 'nope' } });
    await assert.rejects(bad.connect(), /authentication failed/);
  } finally {
    server.close();
    await herdr.close();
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

test('a live terminal over SSH: frames, input and a clean end', async () => {
  // A herdr that sends back every line it gets as a frame.
  fs.writeFileSync(
    path.join(dir, 'herdr'),
    `#!/bin/sh
echo "{\\"type\\":\\"terminal.frame\\",\\"bytes\\":\\"$(printf '%s' "$*|$HERDR_SOCKET_PATH" | base64 -w0)\\"}"
while read -r line; do echo "{\\"type\\":\\"terminal.frame\\",\\"bytes\\":\\"$(printf '%s' "$line" | base64 -w0)\\"}"; case "$line" in *bye*) echo '{"type":"terminal.closed","reason":"over"}'; exit 0;; esac; done
`,
    { mode: 0o755 },
  );
  const server = await startSsh();
  const transport = new SshTransport({ host: '127.0.0.1', port: server.address().port, username: 'dev', hostKey: hostFingerprint, auth: { type: 'password', password: 'letmein-123' } });
  try {
    await transport.connect();
    const frames = [];
    const ended = await new Promise((resolve) => {
      const term = new LiveTerminal({
        machine: { transport, call: async () => ({}) },
        paneId: 'w1:p1',
        size: { cols: 90, rows: 20 },
        onData: (data) => {
          frames.push(Buffer.from(data, 'base64').toString());
          if (frames.length === 1) {
            term.input('grüße');
            term.input('bye');
          }
        },
        onClosed: resolve,
      });
      term.start();
    });
    assert.deepEqual(frames, [`terminal session control w1:p1 --cols 90 --rows 20|${herdrSock}`, '{"type":"terminal.input","text":"grüße"}', '{"type":"terminal.input","text":"bye"}']);
    assert.equal(ended.reason, 'over');
  } finally {
    transport.close();
    await new Promise((r) => server.close(r));
  }
});
