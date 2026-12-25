// How the orchestrator agent reaches Vicar: its `vicar` command (bin/vicar-cli.js
// on this machine, a sh + curl script on a server, see hosts.js) posts the
// command line to this HTTP server on 127.0.0.1 with a bearer token. On a
// server the port arrives through an SSH remote forward. Nothing listens on a
// network interface, and every request needs a token Vicar issued.

import http from 'node:http';
import { randomToken } from '../crypto.js';
import { logger } from '../log.js';

const log = logger('bridge');
const MAX_BODY = 1e6;

export class ToolBridge {
  /**
   * @param {object} opts
   * @param {(argv: string[], stdin: string|undefined) => Promise<{ok: boolean, text: string}>} opts.cli
   */
  constructor({ cli }) {
    this.cli = cli;
    this.tokens = new Set();
    this.http = null; // { server, port }, started on first use
    this.starting = null;
  }

  /** Port of the token-protected endpoint on 127.0.0.1. */
  httpPort() {
    if (this.http) return Promise.resolve(this.http.port);
    this.starting ??= new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.handle(req, res));
      server.requestTimeout = 0; // `vicar wait` and confirmations can take minutes
      server.once('error', reject);
      server.listen(Number(process.env.VICAR_BRIDGE_PORT) || 0, '127.0.0.1', () => {
        this.http = { server, port: server.address().port };
        resolve(this.http.port);
      });
    }).finally(() => (this.starting = null));
    return this.starting;
  }

  stop() {
    this.http?.server.close();
    this.http = null;
  }

  issueToken() {
    const t = randomToken();
    this.tokens.add(t);
    return t;
  }

  revokeToken(t) {
    this.tokens.delete(t);
  }

  /** A command that is cut off (its agent was stopped) must not take Vicar down. */
  async handle(req, res) {
    try {
      await this.answer(req, res);
    } catch (err) {
      log.debug(`request ended early: ${err.message}`);
      res.destroy();
    }
  }

  async answer(req, res) {
    const reply = (status, text) => {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(text);
    };
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ') || !this.tokens.has(auth.slice(7).trim())) return reply(401, 'vicar: not authorized (restart the orchestrator from Vicar).');
    if (req.method !== 'POST' || req.url !== '/cli') return reply(404, 'not found');
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > MAX_BODY) return reply(413, 'vicar: input too large');
    }
    let argv;
    let stdin;
    if ((req.headers['content-type'] ?? '').startsWith('application/json')) {
      try {
        const json = JSON.parse(body || '{}');
        argv = Array.isArray(json.argv) ? json.argv.map(String) : [];
        stdin = typeof json.stdin === 'string' ? json.stdin : undefined;
      } catch {
        return reply(400, 'vicar: bad request');
      }
    } else {
      const form = new URLSearchParams(body);
      argv = form.getAll('arg');
      stdin = form.has('stdin') ? form.get('stdin') : undefined;
    }
    try {
      const r = await this.cli(argv, stdin);
      reply(r.ok ? 200 : 422, r.text);
    } catch (err) {
      log.warn('vicar command failed', err.message);
      reply(500, `vicar: ${err.message}`);
    }
  }
}
