// The orchestrator's agent on another machine: RemoteHost runs commands over
// SSH and hands the agent Vicar's tools as MCP over HTTP through an SSH remote
// forward. The in-process ssh2 server runs exec requests with a local shell
// (HOME pointed at a temp dir) and implements tcpip-forward like OpenSSH.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import ssh2 from 'ssh2';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = path.join(dir, 'data');
const fakeHome = path.join(dir, 'home');
fs.mkdirSync(fakeHome);

const { SshTransport } = await import('../src/herdr/transports.js');
const { RemoteHost, shQuote } = await import('../src/orchestrator/hosts.js');
const { ToolBridge } = await import('../src/orchestrator/bridge.js');
const { detectAgents } = await import('../src/orchestrator/agents.js');
const { sha256Fingerprint } = await import('../src/crypto.js');

const { Server, utils } = ssh2;
const hostKey = utils.generateKeyPairSync('ed25519');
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

test('remote host: commands, private files and Vicar tools over an SSH remote forward', async () => {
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
  const calls = [];
  const bridge = new ToolBridge({
    definitions: () => [{ name: 'list_sessions', description: 'List sessions', input_schema: { type: 'object', properties: {} } }],
    call: async (name, args) => {
      calls.push([name, args]);
      return { ok: true, text: `called ${name}` };
    },
  });
  await bridge.start();
  const host = new RemoteHost(machine, bridge);
  try {
    // Commands run in the remote home, in Vicar's work dir.
    assert.equal(await host.home(), fakeHome);
    assert.equal(await host.workDir(), `${fakeHome}/.cache/vicar/brain`);
    const pwd = await host.runScript('pwd');
    assert.equal(pwd.stdout.trim(), `${fakeHome}/.cache/vicar/brain`);

    // stdin/stdout streaming, as the agent CLIs use it.
    const cat = host.spawnShell('cat');
    let echoed = '';
    cat.stdout.on('data', (d) => (echoed += d));
    const closed = new Promise((resolve) => cat.on('close', resolve));
    cat.stdin.write('{"hello":1}\n');
    await new Promise((r) => setTimeout(r, 200));
    cat.stdin.end();
    assert.equal(await closed, 0);
    assert.equal(echoed, '{"hello":1}\n');

    // Private files (the MCP config holds a token).
    const file = await host.writePrivateFile('mcp-test.json', '{"secret":true}');
    assert.equal(file, `${fakeHome}/.cache/vicar/mcp-test.json`);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"secret":true}');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    await host.removeFile(file);
    assert.ok(!fs.existsSync(file));

    // Tools: MCP over HTTP on the remote 127.0.0.1, forwarded back to Vicar.
    const token = bridge.issueToken();
    const tools = await host.toolServer(bridge, token);
    assert.equal(tools.type, 'http');
    assert.match(tools.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const post = (body, auth = tools.headers.Authorization) =>
      `${shQuote(process.execPath)} -e ${shQuote(`fetch(${JSON.stringify(tools.url)},{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream',authorization:${JSON.stringify(auth)}},body:${JSON.stringify(JSON.stringify(body))}}).then(async r=>console.log(r.status, await r.text()))`)}`;
    const run = async (body, auth) => {
      const r = await host.runScript(post(body, auth), { timeoutMs: 15000 });
      const [status, ...rest] = r.stdout.trim().split(' ');
      return { status: Number(status), body: rest.join(' ') };
    };
    const init = await run({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    assert.equal(init.status, 200);
    assert.equal(JSON.parse(init.body).result.serverInfo.name, 'vicar');
    assert.equal((await run({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    const list = JSON.parse((await run({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).body);
    assert.deepEqual(list.result.tools.map((t) => t.name), ['list_sessions']);
    const call = JSON.parse((await run({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_sessions', arguments: { x: 1 } } })).body);
    assert.equal(call.result.content[0].text, 'called list_sessions');
    assert.deepEqual(calls, [['list_sessions', { x: 1 }]]);
    assert.equal((await run({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, 'Bearer wrong')).status, 401);
    bridge.revokeToken(token);
    assert.equal((await run({ jsonrpc: '2.0', id: 5, method: 'tools/list' })).status, 401);

    // Agent detection runs one probe script over SSH.
    const agents = await detectAgents(host, { refresh: true });
    assert.deepEqual(agents.map((a) => a.id), ['claude', 'codex', 'opencode', 'agy', 'gemini']);
  } finally {
    host.release();
    bridge.stop();
    transport.close();
    server.close();
  }
});
