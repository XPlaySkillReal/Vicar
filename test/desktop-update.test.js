// The desktop app's update: what Vicar hands out, and what the page makes of it.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanUp, dir, startVicar } from './app-helpers.js';

const { desktopVersion, installCommand } = await import('../src/desktop.js');
const { isNewer, updateFrom } = await import('../web/js/desktop.js');

let v;
after(async () => {
  await v?.stop();
  if (v) await cleanUp(v.world);
});

test('the version belongs to exactly this build', () => {
  const program = path.join(dir, 'vicar-desktop-x86_64');
  const sha256 = 'a'.repeat(64);
  const about = (o) => fs.writeFileSync(`${program}.json`, JSON.stringify({ name: '0.3.0', size: 6, sha256, ...o }));
  assert.equal(desktopVersion(program), null, 'nothing built');
  fs.writeFileSync(program, 'an app');
  assert.equal(desktopVersion(program), null, 'no version file');
  about({});
  assert.deepEqual(desktopVersion(program), { name: '0.3.0', size: 6, sha256 });
  about({ size: 7 });
  assert.equal(desktopVersion(program), null, 'left from another build');
  about({ name: 'new' });
  assert.equal(desktopVersion(program), null);
});

test('the install command keeps the address the app has open', () => {
  const more = { user: 'me', node: '/usr/bin/node', root: '/home/me/vicar' };
  assert.equal(installCommand({ host: '192.168.0.10:3077', ...more }), "ssh me@192.168.0.10 'VICAR_URL=https://192.168.0.10:3077 /usr/bin/node /home/me/vicar/scripts/desktop-installer.js' | sh");
  assert.match(installCommand({ host: '[fd00::1]:3077', ...more }), /^ssh me@fd00::1 /);
  assert.ok(installCommand({ host: 'example.com', ...more, root: '/home/me/my vicar' }).includes("my vicar/scripts"));
  assert.equal(installCommand({ host: 'a b', ...more }), null);
  assert.equal(installCommand({ host: undefined, ...more, user: 'x;y' }).includes("'x;y@"), true);
});

test('an update is offered only for a higher version, and to an app that does not know its own', () => {
  assert.ok(isNewer('0.10.0', '0.9.3'));
  assert.ok(!isNewer('0.3.0', '0.3.0'));
  assert.ok(!isNewer('0.2.9', '0.3.0'));
  const offer = { version: { name: '0.3.0', size: 1 }, command: 'ssh' };
  assert.equal(updateFrom('0.3.0', offer).available, false);
  assert.deepEqual([updateFrom('0.2.0', offer).available, updateFrom('0.2.0', offer).byItself], [true, true]);
  assert.deepEqual([updateFrom(null, offer).available, updateFrom(null, offer).byItself], [true, false]);
  assert.equal(updateFrom(null, { version: null }).available, false);
});

test('only who is signed in gets it', async () => {
  v = await startVicar();
  for (const p of ['/api/app/desktop', '/api/app/desktop/program']) assert.equal((await v.api('GET', p)).status, 401, p);
  await v.signIn();
  const { status, body } = await v.api('GET', '/api/app/desktop');
  assert.equal(status, 200);
  assert.equal(body.arch, 'x86_64');
  assert.match(body.command, /^ssh .*desktop-installer\.js' \| sh$/);
});
