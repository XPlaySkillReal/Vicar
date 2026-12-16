// Internal tool bridge for CLI brains (Claude Code, ACP agents). They load
// bin/vicar-mcp.js as an MCP server; that process forwards tools/list and
// tools/call to this HTTP server on a private unix socket (mode 0600; a named
// pipe on Windows) with a per-process bearer token. Nothing here listens on
// the network.

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { ensureDir, paths, ROOT_DIR } from '../config.js';
import { randomToken } from '../crypto.js';
import { logger } from '../log.js';

const log = logger('bridge');
const IS_WINDOWS = process.platform === 'win32';
export const BRIDGE_SCRIPT = path.join(ROOT_DIR, 'bin', 'vicar-mcp.js');

export class ToolBridge {
  /**
   * @param {object} opts
   * @param {() => object[]} opts.definitions  tool definitions (Anthropic format)
   * @param {(name: string, args: object) => Promise<{ok: boolean, text: string}>} opts.call
   */
  constructor({ definitions, call }) {
    this.definitions = definitions;
    this.call = call;
    this.tokens = new Set();
    this.socketPath = IS_WINDOWS
      ? `\\\\.\\pipe\\vicar-bridge-${createHash('sha256').update(paths.runDir).digest('hex').slice(0, 12)}`
      : path.join(paths.runDir, 'bridge.sock');
    this.server = null;
  }

  async start() {
    ensureDir(paths.runDir);
    if (!IS_WINDOWS) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        /* not there */
      }
    }
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.socketPath, resolve);
    });
    if (!IS_WINDOWS) fs.chmodSync(this.socketPath, 0o600);
  }

  stop() {
    this.server?.close();
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      /* ignore */
    }
  }

  issueToken() {
    const t = randomToken();
    this.tokens.add(t);
    return t;
  }

  revokeToken(t) {
    this.tokens.delete(t);
  }

  /** Environment for a spawned bin/vicar-mcp.js. */
  env(token) {
    return { VICAR_BRIDGE_SOCKET: this.socketPath, VICAR_BRIDGE_TOKEN: token };
  }

  async handle(req, res) {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ') || !this.tokens.has(auth.slice(7))) return send(401, { error: 'unauthorized' });
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 1e6) return send(413, { error: 'too large' });
    }
    let json = {};
    try {
      json = body ? JSON.parse(body) : {};
    } catch {
      return send(400, { error: 'bad json' });
    }
    if (req.url === '/tools/list') {
      return send(200, {
        tools: this.definitions().map((d) => ({ name: d.name, description: d.description, inputSchema: d.input_schema })),
      });
    }
    if (req.url === '/tools/call') {
      try {
        const r = await this.call(String(json.name ?? ''), json.arguments ?? {});
        return send(200, { content: [{ type: 'text', text: r.text }], isError: !r.ok });
      } catch (err) {
        log.warn('tool call failed', err.message);
        return send(200, { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true });
      }
    }
    send(404, { error: 'not found' });
  }
}
