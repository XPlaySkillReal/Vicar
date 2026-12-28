// What the page inside the Android app says about an update.

import test from 'node:test';
import assert from 'node:assert/strict';
import { androidApp, phoneUpdateFrom } from '../web/js/phone-app.js';

const info = { android: true, size: 25, version: { name: '1.3.0', code: 8, sha256: '' }, addresses: ['https://192.168.0.10:3077', 'https://mein-server:3077'] };

test('the app is known by its user agent', () => {
  assert.deepEqual(androidApp('Mozilla/5.0 VicarApp/1.3.0+8 (android)'), { name: '1.3.0', code: 8 });
  assert.deepEqual(androidApp('Mozilla/5.0 VicarApp/1.0 (android)'), { name: null, code: null }, 'before 1.3');
  assert.equal(androidApp('Mozilla/5.0 VicarApp/1.0 (ios)'), null);
  assert.equal(androidApp('Mozilla/5.0 (Linux; Android 16)'), null);
  assert.equal(androidApp(undefined), null);
});

test('only a higher code is an update', () => {
  const at = (code) => phoneUpdateFrom({ name: 'x', code }, info).available;
  assert.deepEqual([at(7), at(8), at(9)], [true, false, false]);
  assert.equal(phoneUpdateFrom({ name: 'x', code: 7 }, { ...info, version: null }).available, false, 'Vicar names no version');
});

test('an app that names no version gets the download at Vicar’s own address', () => {
  const u = phoneUpdateFrom({ name: null, code: null }, info);
  assert.equal(u.available, true);
  assert.equal(u.byItself, false);
  assert.equal(u.download, 'https://192.168.0.10:3077/api/app/android.apk');
});
