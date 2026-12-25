// Shared test helpers. Every test file runs in its own process, so a file can
// point VICAR_DATA_DIR at a temp dir before it imports any Vicar module.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const made = [];
const children = [];

/**
 * A temporary folder, removed when the test file ends, also on an error or a
 * signal: /tmp is often kept in RAM. Its name carries the process id, so the
 * next run can remove what a killed one (SIGKILL) had to leave behind.
 */
export function tempDir(prefix = 'vicar-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}${process.pid}-`));
  made.push(dir);
  return dir;
}

/** End this child process with the test file, before its folders are removed. */
export function endWithTest(child) {
  children.push(child);
  return child;
}

const remove = (dir) => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* a leftover folder must not fail the test */
  }
};
// Only at the end: something may still be writing its last line.
process.on('exit', () => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  made.forEach(remove);
});
// A signal alone would end the process without 'exit'. Not once(): the runner
// often sends a second one, which must not end the clean-up half way.
for (const [sig, n] of [['SIGHUP', 1], ['SIGINT', 2], ['SIGTERM', 15]]) process.on(sig, () => process.exit(128 + n));

/** Folders of test processes that are gone. The hour is for a process this one cannot see (a container that shares /tmp). */
export function sweepTempDirs(root = os.tmpdir(), olderThan = 3600_000) {
  for (const name of fs.readdirSync(root)) {
    const pid = /^vicar-[a-z]+-(\d+)-\w{6}$/.exec(name)?.[1];
    if (!pid) continue;
    const dir = path.join(root, name);
    try {
      if (Date.now() - fs.lstatSync(dir).mtimeMs < olderThan) continue;
      process.kill(Number(pid), 0); // throws when there is no such process
    } catch (err) {
      if (err.code === 'ESRCH') remove(dir);
    }
  }
}
sweepTempDirs();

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
