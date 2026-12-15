#!/usr/bin/env node
// Vicar's MCP server (stdio). CLI brains such as Claude Code, OpenCode,
// Antigravity, Gemini CLI or Codex start this process; it exposes Vicar's
// orchestration tools and forwards every call to the running Vicar server
// over a private unix socket. Requires VICAR_BRIDGE_SOCKET and VICAR_BRIDGE_TOKEN.

import http from 'node:http';
import readline from 'node:readline';

const SOCKET = process.env.VICAR_BRIDGE_SOCKET;
const TOKEN = process.env.VICAR_BRIDGE_TOKEN;

function bridge(pathname, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body ?? {});
    const req = http.request(
      {
        socketPath: SOCKET,
        path: pathname,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), authorization: `Bearer ${TOKEN}` },
        timeout: 15 * 60 * 1000,
      },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          try {
            const json = JSON.parse(out);
            if (res.statusCode !== 200) reject(new Error(json.error ?? `HTTP ${res.statusCode}`));
            else resolve(json);
          } catch {
            reject(new Error('Bad response from Vicar'));
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Vicar did not answer in time')));
    req.end(data);
  });
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => id !== undefined && send({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => id !== undefined && send({ jsonrpc: '2.0', id, error: { code, message } });
  try {
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'vicar', version: '0.1.0' },
          instructions: 'Tools to control coding-agent sessions in herdr through Vicar.',
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply(await bridge('/tools/list'));
      case 'tools/call':
        return reply(await bridge('/tools/call', { name: params?.name, arguments: params?.arguments ?? {} }));
      default:
        if (method?.startsWith('notifications/')) return;
        return fail(-32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (method === 'tools/call') return reply({ content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true });
    return fail(-32603, err.message);
  }
}

if (!SOCKET || !TOKEN) {
  process.stderr.write('vicar-mcp: VICAR_BRIDGE_SOCKET and VICAR_BRIDGE_TOKEN must be set (Vicar starts this itself).\n');
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  handle(msg);
});
rl.on('close', () => process.exit(0));
