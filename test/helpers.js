// Shared test helpers. Every test file runs in its own process, so a file can
// point VICAR_DATA_DIR at a temp dir before it imports any Vicar module.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const made = [];

/** A temporary folder, removed when the test file ends: /tmp is often kept in RAM. */
export function tempDir(prefix = 'vicar-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}
// Only at the end: something may still be writing its last line.
process.on('exit', () => {
  for (const dir of made) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* a leftover folder must not fail the test */
    }
  }
});

/**
 * A fake herdr: newline-delimited JSON over a unix socket, one request per
 * connection; `events.subscribe` keeps the connection open.
 * handlers: { [method]: (params) => result | Promise<result> | throws {code, message} }
 */
export function fakeHerdr(socketPath, handlers) {
  const subscribers = new Set();
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (req.method === 'events.subscribe') {
        sock.write(JSON.stringify({ id: req.id, result: { type: 'subscription_started' } }) + '\n');
        subscribers.add(sock);
        sock.on('close', () => subscribers.delete(sock));
        return;
      }
      const fn = handlers[req.method];
      Promise.resolve()
        .then(() => {
          if (!fn) throw { code: 'unknown_method', message: `unknown method ${req.method}` };
          return fn(req.params ?? {});
        })
        .then(
          (result) => sock.end(JSON.stringify({ id: req.id, result }) + '\n'),
          (err) => sock.end(JSON.stringify({ id: req.id, error: { code: err.code ?? 'error', message: err.message ?? String(err) } }) + '\n'),
        );
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(socketPath, () =>
      resolve({
        server,
        emit: (event, data) => {
          for (const s of subscribers) s.write(JSON.stringify({ event, data }) + '\n');
        },
        close: () => {
          for (const s of subscribers) s.destroy();
          return new Promise((r) => server.close(r));
        },
      }),
    );
  });
}
