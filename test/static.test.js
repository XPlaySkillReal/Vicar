// The web files: sent once, then only when they changed.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { tempDir } from './helpers.js';
import { serveStatic } from '../src/http/http.js';

test('a file the browser already has is not sent again until it changes', async (t) => {
  const root = tempDir();
  const file = path.join(root, 'a.js');
  fs.writeFileSync(file, 'one');
  const server = http.createServer((req, res) => serveStatic(root, req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const get = (etag) => fetch(`http://127.0.0.1:${server.address().port}/a.js`, { cache: 'no-store', headers: { connection: 'close', ...(etag ? { 'if-none-match': etag } : {}) } });

  const first = await get();
  assert.equal(await first.text(), 'one');
  const etag = first.headers.get('etag');
  assert.equal((await get(etag)).status, 304);
  fs.writeFileSync(file, 'other');
  const changed = await get(etag);
  assert.deepEqual([changed.status, await changed.text()], [200, 'other']);
});

test('text is compressed for a browser that takes it, and kept until the file changes', async (t) => {
  const root = tempDir();
  const text = 'const a = 1;\n'.repeat(500);
  fs.writeFileSync(path.join(root, 'a.js'), text);
  fs.writeFileSync(path.join(root, 'b.png'), text);
  const server = http.createServer((req, res) => serveStatic(root, req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const get = async (file, accept) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/${file}`, { headers: { connection: 'close', 'accept-encoding': accept } });
    return [res.headers.get('content-encoding'), Number(res.headers.get('content-length')) < text.length, await res.text()];
  };
  assert.deepEqual(await get('a.js', 'gzip, deflate, br'), ['br', true, text]);
  assert.deepEqual(await get('a.js', 'gzip, br;q=0'), ['gzip', true, text]);
  assert.deepEqual(await get('a.js', 'identity'), [null, false, text]);
  assert.deepEqual(await get('b.png', 'gzip, br'), [null, false, text]);
  fs.writeFileSync(path.join(root, 'a.js'), text + text);
  assert.equal((await get('a.js', 'br'))[2], text + text);
});
