// The MCP server an agent starts (stdio) to use the tools Vicar offers its
// thread. It only passes calls on to the host, which hands them to Vicar.
// Socket and token come in the environment, never on the command line.

import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { eachLine, newId, socketPath } from './util.js';

export const MCP_NAME = 'vicar';

/** How a thread's agent starts this file. */
export function mcpServer(thread) {
  thread.mcpToken ??= newId('mcp_', 32);
  return { command: process.execPath, args: [fileURLToPath(import.meta.url)], env: { VICAR_HOST_SOCKET: socketPath(), VICAR_MCP_TOKEN: thread.mcpToken } };
}

function main() {
  const token = process.env.VICAR_MCP_TOKEN;
  const sock = net.connect(socketPath());
  const waiting = new Map();
  let seq = 0;
  const ask = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      waiting.set(id, { resolve, reject });
      sock.write(JSON.stringify({ id, method, params: { token, ...params } }) + '\n');
    });
  eachLine(sock, (line) => {
    const m = JSON.parse(line);
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) w?.reject(new Error(m.error.message));
    else w?.resolve(m.result);
  });
  sock.on('error', () => process.exit(1));
  sock.on('close', () => process.exit(0));

  const methods = {
    initialize: (p) => ({ protocolVersion: p.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: MCP_NAME, version: '1' } }),
    ping: () => ({}),
    'tools/list': async () => ({ tools: await ask('mcp.tools', {}) }),
    'tools/call': async ({ name, arguments: args = {} }) => {
      const r = await ask('mcp.call', { name, args }).catch((err) => ({ ok: false, text: err.message }));
      return { content: [{ type: 'text', text: r.text || '(done)' }], isError: !r.ok };
    },
  };
  const out = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  eachLine(process.stdin, async (line) => {
    const { id, method, params = {} } = JSON.parse(line);
    if (id === undefined) return; // a notification
    if (!Object.hasOwn(methods, method)) return out({ id, error: { code: -32601, message: 'Method not found' } });
    try {
      out({ id, result: await methods[method](params) });
    } catch (err) {
      out({ id, error: { code: -32000, message: err.message } });
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
