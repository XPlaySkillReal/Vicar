import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';
import { unpack, KROKO_MODELS, modelKey } from '../src/voice/kroko-models.js';

function container(header, parts) {
  const h = Buffer.from(JSON.stringify(header));
  const chunks = [u32(h.length), h];
  for (const p of parts) chunks.push(u32(p.length), p);
  return Buffer.concat(chunks);
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}

const PARTS = [Buffer.from('encoder-bytes'), Buffer.from('decoder'), Buffer.from('joiner!'), Buffer.from('<blk> 0\na 1\n')];

test('unpacks a Kroko community model into its parts', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'm.data');
  fs.writeFileSync(file, container({ id: 'x', type: 'zipformer2', free: true, language: { iso: 'DE' } }, PARTS));
  const dest = path.join(dir, 'de');
  const info = await unpack(file, dest);
  assert.equal(info.type, 'zipformer2');
  assert.equal(info.source, 'm.data');
  assert.deepEqual(fs.readFileSync(path.join(dest, 'encoder.onnx')), PARTS[0]);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'decoder.onnx')), PARTS[1]);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'joiner.onnx')), PARTS[2]);
  assert.equal(fs.readFileSync(path.join(dest, 'tokens.txt'), 'utf8'), '<blk> 0\na 1\n');
  assert.ok(fs.existsSync(path.join(dest, 'model.json')));
  assert.ok(!fs.existsSync(dest + '.tmp'));
});

test('refuses encrypted, truncated and foreign files', async () => {
  const dir = tempDir();
  const cases = {
    pro: container({ type: 'zipformer2', free: false }, PARTS),
    truncated: container({ type: 'zipformer2', free: true }, PARTS).subarray(0, 60),
    foreign: Buffer.from('PK\u0003\u0004 definitely not a model file'),
    badtype: container({ type: 'whisper', free: true }, PARTS),
  };
  for (const [name, bytes] of Object.entries(cases)) {
    const file = path.join(dir, `${name}.data`);
    fs.writeFileSync(file, bytes);
    const dest = path.join(dir, name);
    await assert.rejects(unpack(file, dest), undefined, name);
    assert.ok(!fs.existsSync(dest), `${name}: nothing left behind`);
    assert.ok(!fs.existsSync(dest + '.tmp'), `${name}: no temp dir left`);
  }
});

test('every language has a fast community model, most an accurate one too', () => {
  for (const [key, file] of Object.entries(KROKO_MODELS)) {
    if (key.endsWith('-accurate')) assert.match(file, /^Kroko-[A-Z]{2}-Community-128-L-Streaming-001\.data$/, key);
    else assert.match(file, /^Kroko-[A-Z]{2}-Community-64-L-Streaming-001\.data$/, key);
  }
  assert.equal(modelKey('de', 'fast'), 'de');
  assert.equal(modelKey('de', 'accurate'), 'de-accurate');
  assert.equal(modelKey('de', undefined), 'de');
  // Swedish has no 128-frame model: the fast one it is.
  assert.equal(modelKey('sv', 'accurate'), 'sv');
  assert.equal(KROKO_MODELS['he-accurate'], 'Kroko-IW-Community-128-L-Streaming-001.data');
});
