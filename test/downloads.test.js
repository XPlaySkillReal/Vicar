// What Vicar loads from elsewhere: a fixed revision, checked; and how long its certificate lasts.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = path.join(dir, 'data');
delete process.env.VICAR_TLS_CERT;

const { download } = await import('../src/voice/download.js');
const { KROKO_MODELS, KROKO_MODEL_BASE, KROKO_SHA256 } = await import('../src/voice/kroko-models.js');
const { PARAKEET_BASE, PARAKEET_FILES } = await import('../src/voice/parakeet.js');
const { POCKET_FILES, POCKET_PROGRAMS } = await import('../src/voice/pocket.js');
const { SUPERTONIC_FILES } = await import('../src/voice/supertonic.js');
const { certificateState, loadTls, retireCertificate } = await import('../src/tls.js');
const { paths } = await import('../src/config.js');

test('a model file is only kept with the checksum expected', async () => {
  const server = http.createServer((_req, res) => res.end('a model'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/m`;
  const file = path.join(dir, 'm.data');
  const get = (sha256) => download(url, file, { sha256, onProgress() {} });
  try {
    await assert.rejects(get('0'.repeat(64)), /does not match its checksum/);
    await assert.rejects(get(undefined), /does not match its checksum/);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('m.')), []);
    await get(crypto.createHash('sha256').update('a model').digest('hex'));
    assert.equal(fs.readFileSync(file, 'utf8'), 'a model');
  } finally {
    server.close();
  }
});

test('every speech model has its checksum, at a fixed revision', () => {
  assert.match(KROKO_MODEL_BASE, /\/resolve\/[0-9a-f]{40}\/$/);
  assert.deepEqual(Object.keys(KROKO_SHA256).sort(), Object.keys(KROKO_MODELS).sort());
  for (const sum of Object.values(KROKO_SHA256)) assert.match(sum, /^[0-9a-f]{64}$/);
  assert.equal(new Set(Object.values(KROKO_SHA256)).size, Object.keys(KROKO_MODELS).length);
  assert.match(PARAKEET_BASE, /\/resolve\/[0-9a-f]{40}\/$/);
  for (const [, , sum] of Object.values(PARAKEET_FILES)) assert.match(sum, /^[0-9a-f]{64}$/);
  for (const [, , sum, from] of [...Object.values(SUPERTONIC_FILES), ...Object.values(POCKET_FILES)]) {
    assert.match(sum, /^[0-9a-f]{64}$/);
    assert.match(from, /\/resolve\/[0-9a-f]{40}\//);
  }
  for (const [, , sum] of Object.values(POCKET_PROGRAMS)) assert.match(sum, /^[0-9a-f]{64}$/);
});

test('the certificate says when it ends; a new one only on request', async () => {
  const { cert } = await loadTls();
  const now = certificateState(cert);
  assert.equal(now.own, true);
  assert.equal(now.soon, false);
  assert.equal(certificateState(cert, now.until - 30 * 24 * 3600 * 1000).soon, true);
  assert.equal(certificateState(null), null);
  assert.equal(String((await loadTls()).cert), String(cert), 'kept over a restart');
  assert.equal(retireCertificate(), true);
  assert.notEqual(String((await loadTls()).cert), String(cert));
  assert.equal(fs.readFileSync(path.join(paths.tlsDir, 'cert.pem.old'), 'utf8'), String(cert));
});
