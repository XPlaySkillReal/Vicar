// The phone app's version, which its update check asks for.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = path.join(dir, 'data');
const { apkVersion } = await import('../src/phone.js');

test('the version belongs to exactly this build', () => {
  const apk = path.join(dir, 'vicar-android.apk');
  const about = (v) => fs.writeFileSync(path.join(dir, 'vicar-android.json'), typeof v === 'string' ? v : JSON.stringify(v));
  const sha256 = 'a'.repeat(64);
  fs.writeFileSync(apk, 'an app');
  assert.equal(apkVersion(apk), null, 'no version file');
  about({ name: '1.2.0', code: 7, size: 6, sha256 });
  assert.deepEqual(apkVersion(apk), { name: '1.2.0', code: 7, sha256 });
  about({ name: '1.2.0', code: 7, size: 99, sha256 });
  assert.equal(apkVersion(apk), null, 'left from another build');
  about('{ broken');
  assert.equal(apkVersion(apk), null);
});
