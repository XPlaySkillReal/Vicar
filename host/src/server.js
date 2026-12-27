// The socket Vicar talks to: newline-delimited JSON over a unix socket only
// this user can open. Vicar on another machine reaches it through SSH, so the
// host never listens on the network.
//
//   -> { id, method, params }     <- { id, result } | { id, error: { code, message } }
//   <- { event, data }            thread, ask, ended, gone, limits, agents, items, tool

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { eachLine, log, socketPath } from './util.js';

export function serve(host, file = socketPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const clients = new Set();
  const server = net.createServer((sock) => {
    const client = new Client(host, sock);
    clients.add(client);
    sock.on('close', () => clients.delete(client));
  });
  server.closeAll = () => {
    for (const c of clients) c.sock.destroy();
    server.close();
  };
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    const umask = process.umask(0o177);
    try {
      server.listen(file, () => resolve(server));
    } finally {
      process.umask(umask);
    }
  });
}

/** Is a host answering on this socket? Its answer to `hello`, or null. */
export function probe(file = socketPath(), timeoutMs = 3000) {
  return new Promise((resolve) => {
    const sock = net.connect(file);
    const end = (v) => (clearTimeout(timer), sock.destroy(), resolve(v));
    const timer = setTimeout(() => end(null), timeoutMs);
    sock.on('error', () => end(null));
    sock.on('connect', () => sock.write('{"id":1,"method":"hello"}\n'));
    eachLine(sock, (line) => end(JSON.parse(line).result ?? null));
  });
}

class Client {
  constructor(host, sock) {
    this.host = host;
    this.sock = sock;
    this.watching = new Map(); // thread id -> listener count is always one
    this.kits = [];
    const onEvent = (event, data) => this.events && this.write({ event, data });
    const onItems = (thread, data) => this.watching.has(thread) && this.write({ event: 'items', data });
    host.on('event', onEvent);
    host.on('items', onItems);
    eachLine(sock, (line) => this.receive(line));
    sock.on('error', () => {});
    sock.on('close', () => {
      host.off('event', onEvent);
      host.off('items', onItems);
      for (const id of [...this.watching.keys()]) this.unwatch(id);
      for (const [name, kit] of this.kits) host.dropToolkit(name, kit);
    });
  }

  write(msg) {
    if (!this.sock.destroyed) this.sock.write(JSON.stringify(msg) + '\n');
  }

  unwatch(id) {
    if (!this.watching.delete(id)) return;
    const t = this.host.threads.get(id);
    if (t) t.watchers = Math.max(0, (t.watchers ?? 1) - 1);
  }

  /** What belongs to this connection and not to the host. */
  own = {
    subscribe: () => {
      this.events = true;
    },
    'thread.watch': async ({ thread, ...p }) => {
      const t = this.host.get(thread);
      if (!this.watching.has(thread)) {
        this.watching.set(thread, true);
        t.watchers = (t.watchers ?? 0) + 1;
      }
      return this.host.call('thread.read', { thread, ...p });
    },
    'thread.unwatch': ({ thread }) => this.unwatch(thread),
    /** Vicar offers tools; agents of threads with this toolkit can call them. */
    'tools.offer': ({ name, tools }) => {
      const kit = { tools, call: (c) => this.write({ event: 'tool', data: c }) };
      this.host.toolkits.set(name, kit);
      this.kits.push([name, kit]);
    },
    /** From mcp.js, for the agent of one thread. */
    'mcp.tools': ({ token }) => this.host.toolkits.get(this.threadOf(token).meta.toolkit)?.tools ?? [],
    'mcp.call': ({ token, name, args }) => this.host.callTool(this.threadOf(token), name, args),
  };

  threadOf(token) {
    const t = [...this.host.threads.values()].find((x) => x.mcpToken && x.mcpToken === token);
    if (!t) throw new Error('This tool connection is no longer valid');
    return t;
  }

  async receive(line) {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return this.sock.destroy();
    }
    const { id, method, params = {} } = req ?? {};
    try {
      const result = Object.hasOwn(this.own, method) ? await this.own[method](params) : await this.host.call(method, params, this);
      if (id !== undefined) this.write({ id, result: result ?? null });
    } catch (err) {
      if (!err.code) log.debug(`${method}: ${err.stack}`);
      if (id !== undefined) this.write({ id, error: { code: err.code ?? 'error', message: err.message } });
    }
  }
}
