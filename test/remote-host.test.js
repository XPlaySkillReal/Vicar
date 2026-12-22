// The orchestrator's agent on another machine: RemoteHost writes its folder
// over SSH and the `vicar` command there (sh + curl) reaches Vicar through an
// SSH remote forward. The in-process ssh2 server runs exec requests with a
// local shell (HOME pointed at a temp dir) and implements tcpip-forward like
// OpenSSH.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import ssh2 from 'ssh2';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = path.join(dir, 'data');
const fakeHome = path.join(dir, 'home');
fs.mkdirSync(fakeHome);

const { SshTransport } = await import('../src/herdr/transports.js');
const { RemoteHost } = await import('../src/orchestrator/hosts.js');
const { shQuote } = await import('../src/shell.js');
const { ToolBridge } = await import('../src/orchestrator/bridge.js');
const { detectHarnesses } = await import('../src/orchestrator/harnesses.js');
const { sha256Fingerprint } = await import('../src/crypto.js');
const { newKeyPair } = await import('../src/herdr/keypair.js');

const { Server, utils } = ssh2;
const hostKey = newKeyPair();
const fingerprint = sha256Fingerprint(utils.parseKey(hostKey.private).getPublicSSH());

function startSsh() {
  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    client.on('authentication', (ctx) => (ctx.method === 'password' && ctx.password === 'pw-123456' ? ctx.accept() : ctx.reject(['password'])));
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec();
          const child = spawn('sh', ['-c', info.command], { env: { ...process.env, HOME: fakeHome }, stdio: ['pipe', 'pipe', 'pipe'] });
          stream.pipe(child.stdin);
          child.stdout.pipe(stream, { end: false });
          child.stderr.pipe(stream.stderr, { end: false });
          child.on('close', (code) => {
            stream.exit(code ?? 0);
            stream.end();
          });
          stream.on('close', () => child.kill());
        });
      });
      client.on('request', (accept, reject, name, info) => {
        if (name !== 'tcpip-forward') return reject?.();
        const listener = net.createServer((sock) => {
          client.forwardOut(info.bindAddr, listener.address().port, sock.remoteAddress, sock.remotePort, (err, ch) => {
            if (err) return sock.destroy();
            sock.pipe(ch).pipe(sock);
          });
        });
        listener.listen(info.bindPort, '127.0.0.1', () => accept(listener.address().port));
        client.on('close', () => listener.close());
      });
    });
    client.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const hasCurl = spawnSync('sh', ['-c', 'command -v curl']).status === 0;

test('remote host: private folder and the vicar command over an SSH remote forward', { skip: !hasCurl && 'curl is not installed' }, async () => {
  const server = await startSsh();
  const transport = new SshTransport({
    host: '127.0.0.1',
    port: server.address().port,
    username: 'dev',
    hostKey: fingerprint,
    socketPath: '/nonexistent/herdr.sock', // skip herdr discovery
    auth: { type: 'password', password: 'pw-123456' },
  });
  await transport.connect();
  const machine = { id: 'm1', label: 'testbox', def: { kind: 'ssh' }, transport };
  const seen = [];
  const bridge = new ToolBridge({
    cli: async (argv, stdin) => {
      seen.push({ argv, stdin });
      return argv[0] === 'fail' ? { ok: false, text: 'that failed' } : { ok: true, text: `done: ${argv.join(' ')}` };
    },
  });
  const host = new RemoteHost(machine, bridge);
  try {
    assert.equal(await host.home(), fakeHome);
    const dir = await host.workDir();
    assert.equal(dir, `${fakeHome}/.cache/vicar/brain`);

    const token = bridge.issueToken();
    const { cli } = await host.install({ bridge, token, instructions: (c) => `Use ${c} for everything.` });
    assert.equal(cli, `${dir}/vicar`);
    assert.equal(fs.readFileSync(`${dir}/AGENTS.md`, 'utf8'), `Use ${cli} for everything.`);
    assert.equal(fs.readFileSync(`${dir}/CLAUDE.md`, 'utf8'), '@AGENTS.md\n');
    // The token only sits in a private header file, never in the script.
    assert.equal(fs.readFileSync(`${dir}/.vicar-auth`, 'utf8'), `Authorization: Bearer ${token}\n`);
    assert.equal(fs.statSync(`${dir}/.vicar-auth`).mode & 0o777, 0o600);
    assert.equal(fs.statSync(cli).mode & 0o777, 0o700);
    assert.ok(!fs.readFileSync(cli, 'utf8').includes(token));

    // The agent runs the command in its shell on that machine.
    const run = (line, input) => host.runScript(line, { input, timeoutMs: 15000 });
    let r = await run(`${shQuote(cli)} send local/w1:p1 "it's done & dusted" --all`);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "done: send local/w1:p1 it's done & dusted --all\n");
    assert.deepEqual(seen.at(-1).argv, ['send', 'local/w1:p1', "it's done & dusted", '--all']);

    r = await run(`${shQuote(cli)} say - <<'EOF'\nfirst line\nsecond = line\nEOF`);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(seen.at(-1), { argv: ['say', '-'], stdin: 'first line\nsecond = line\n' });

    r = await run(`${shQuote(cli)} fail`);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, 'that failed\n');

    bridge.revokeToken(token);
    r = await run(`${shQuote(cli)} sessions`);
    assert.equal(r.code, 1);
    assert.equal(seen.length, 3);

    // Which agents the machine has: one probe over SSH.
    const found = await detectHarnesses(host, { refresh: true });
    assert.ok(found.has('claude') && found.has('opencode'));
    assert.equal(typeof found.get('claude').installed, 'boolean');
  } finally {
    host.release();
    bridge.stop();
    transport.close();
    server.close();
  }
});

test('attachments reach an agent on another machine over the real SSH connection, byte for byte', async () => {
  const { Attachments } = await import('../src/attachments.js');
  const { Readable } = await import('node:stream');
  const crypto = await import('node:crypto');
  const server = await startSsh();
  const transport = new SshTransport({
    host: '127.0.0.1',
    port: server.address().port,
    username: 'dev',
    hostKey: fingerprint,
    socketPath: '/nonexistent/herdr.sock',
    auth: { type: 'password', password: 'pw-123456' },
  });
  await transport.connect();
  try {
    const store = new Attachments({ dir: path.join(dir, 'attachments') });
    const bytes = crypto.randomBytes(3 * 1024 * 1024); // binary, and more than one SSH window
    const meta = await store.receive(Readable.from([bytes.subarray(0, 1e6), bytes.subarray(1e6)]), { name: 'core dump.bin' });
    fs.mkdirSync(path.join(fakeHome, 'proj'));
    const machine = { kind: 'ssh', label: 'box', transport };
    const [placed] = await store.deliver([meta.id], { machine, dir: '~/proj' });
    assert.equal(placed.path, path.join(fakeHome, 'proj', '.vicar', 'attachments', `${meta.id.slice(0, 6)}-core_dump.bin`));
    assert.ok(fs.readFileSync(placed.path).equals(bytes));
    assert.equal(fs.readFileSync(path.join(fakeHome, 'proj', '.vicar', '.gitignore'), 'utf8'), '*\n');
  } finally {
    transport.close();
    server.close();
  }
});
