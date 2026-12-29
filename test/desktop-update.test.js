// The desktop app's update: what Vicar hands out, and what the page makes of it.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanUp, dir, PASSWORD, startVicar } from './app-helpers.js';

const { desktopVersion } = await import('../src/desktop.js');
const { isNewer, signInAgain, updateFrom } = await import('../web/js/desktop.js');

// The build Vicar hands out here: any program will do.
const PROGRAM = path.join(dir, 'build', 'vicar-desktop-x86_64');
const APP = fs.readFileSync('/bin/true');
fs.mkdirSync(path.dirname(PROGRAM));
fs.writeFileSync(PROGRAM, APP);
fs.writeFileSync(`${PROGRAM}.json`, JSON.stringify({ name: '0.4.0', size: APP.length, sha256: crypto.createHash('sha256').update(APP).digest('hex') }));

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

test('an update is offered only for a higher version, and to an app that does not know its own', () => {
  assert.ok(isNewer('0.10.0', '0.9.3'));
  assert.ok(!isNewer('0.3.0', '0.3.0'));
  assert.ok(!isNewer('0.2.9', '0.3.0'));
  const offer = { version: { name: '0.3.0', size: 1 }, installer: 'vicar-desktop-0.3.0.sh', secure: true };
  assert.equal(updateFrom('0.3.0', offer).available, false);
  assert.deepEqual([updateFrom('0.2.0', offer).available, updateFrom('0.2.0', offer).byItself], [true, true]);
  assert.deepEqual([updateFrom(null, offer).available, updateFrom(null, offer).byItself], [true, false]);
  assert.equal(updateFrom(null, { version: null }).available, false);
});

test('only who is signed in gets it, and no answer names an account of this machine', async () => {
  v = await startVicar(undefined, { desktopProgram: PROGRAM });
  for (const p of ['/api/app/desktop', '/api/app/desktop/program', '/api/app/desktop/installer']) assert.equal((await v.api('GET', p)).status, 401, p);
  for (const p of ['/api/desktop/pair', '/api/desktop/session']) assert.equal((await v.api('POST', p, {})).status, 401, p);
  await v.signIn();
  const { status, body } = await v.api('GET', '/api/app/desktop');
  assert.equal(status, 200);
  assert.deepEqual(body, { arch: 'x86_64', version: { name: '0.4.0', size: APP.length, sha256: body.version.sha256 }, secure: false, installer: null });
  assert.equal((await v.api('GET', '/api/app/desktop/installer')).status, 409, 'the app would not connect to plain http');
  // Behind a TLS proxy nobody can reach from here: the PC's trust store decides.
  process.env.VICAR_TRUSTED_PROXIES = '127.0.0.1';
  try {
    const res = await fetch(`${v.url}/api/app/desktop/installer`, { headers: { cookie: await secureCookie(), 'x-forwarded-proto': 'https' } });
    assert.equal(res.status, 200);
    const script = await res.text();
    assert.match(script, /https:\/\/127\.0\.0\.1:\d+/);
    assert.ok(!script.includes('BEGIN CERTIFICATE'));
  } finally {
    delete process.env.VICAR_TRUSTED_PROXIES;
  }
});

/** A sign-in as a browser behind the proxy has it. */
async function secureCookie() {
  const res = await fetch(`${v.url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' }, body: JSON.stringify({ password: PASSWORD }) });
  return res.headers.get('set-cookie').split(';')[0];
}

const bearer = (token) => ({ authorization: `Bearer ${token}`, cookie: '' });
const status = async () => (await v.api('GET', '/api/status')).body;
/** What the app does when its page is signed out. The answer's cookie is used from then on. */
const signInWith = (token) => v.api('POST', '/api/desktop/session', {}, bearer(token));

async function pair(name = 'my-pc') {
  const { status: code, body } = await v.api('POST', '/api/desktop/pair', { name });
  assert.equal(code, 200);
  return body.token;
}

test('after a restart of Vicar the app signs in without the password, and the vault opens', async () => {
  assert.equal((await status()).desktop, false);
  const token = await pair();
  assert.equal((await status()).desktop, true);
  const { world } = v;
  await v.stop();
  v = await startVicar(world, { desktopProgram: PROGRAM });

  assert.equal((await status()).authenticated, false, 'the old session is gone');
  assert.equal((await signInWith(token)).status, 200);
  const now = await status();
  assert.deepEqual([now.authenticated, now.unlocked, now.desktop], [true, true, true]);
  assert.equal((await v.api('GET', '/api/bootstrap')).status, 200);

  // Neither the password nor the token is on the disk.
  const data = process.env.VICAR_DATA_DIR;
  const secret = token.slice('vd1_'.length + 13);
  for (const file of fs.readdirSync(data, { recursive: true })) {
    const at = path.join(data, String(file));
    if (!fs.statSync(at).isFile()) continue;
    const text = fs.readFileSync(at, 'latin1');
    assert.ok(!text.includes(PASSWORD) && !text.includes(secret), String(file));
  }
});

test('an app has one entry and one session; a wrong token or a phone gets none', async () => {
  const before = v.cookie();
  const token = await pair('renamed');
  const list = (await v.api('GET', '/api/devices')).body.devices;
  assert.deepEqual(list.map((d) => [d.name, d.platform]), [['renamed', 'linux']]);
  assert.equal((await signInWith(token)).status, 200);
  assert.equal((await v.api('GET', '/api/bootstrap', undefined, { cookie: before })).status, 401, 'the session before this one ended');
  assert.equal((await signInWith(`${token.slice(0, -2)}xx`)).status, 401);

  const phone = (await v.api('POST', '/api/devices/pair', { password: PASSWORD, name: 'Phone', platform: 'android' })).body.token;
  assert.equal((await signInWith(phone)).status, 403);
  assert.equal((await v.api('POST', '/api/desktop/pair', {}, bearer(phone))).status, 403);
});

test('signed in by its token, the app still needs the password for risky changes', async () => {
  for (const [method, p] of [['POST', '/api/devices/pairing'], ['POST', '/api/machines']]) {
    const { status: code, body } = await v.api(method, p, {});
    assert.deepEqual([code, body.code], [403, 'password'], p);
  }
  await v.api('POST', '/api/verify', { password: PASSWORD });
  assert.equal((await v.api('POST', '/api/devices/pairing', {})).status, 200);
});

test('signed in by its token, the app cannot trade that for a sign-in without these limits', async () => {
  const token = await pair();
  assert.equal((await signInWith(token)).status, 200);
  for (const body of [{}, { phones: true }]) {
    const { status: code, body: answer } = await v.api('POST', '/api/logout-everywhere', body);
    assert.deepEqual([code, answer.code], [403, 'password']);
  }
  // Nothing happened: the same app, still listed, still asked for the password.
  assert.equal((await status()).desktop, true);
  assert.ok((await v.api('GET', '/api/devices')).body.devices.some((d) => d.platform === 'linux'));
  // A new token for itself changes nothing about that either.
  const next = await pair();
  assert.equal((await status()).desktop, true);
  for (const p of ['/api/devices/pairing', '/api/machines', '/api/logout-everywhere']) assert.equal((await v.api('POST', p, {})).body.code, 'password', p);

  assert.equal((await v.api('POST', '/api/verify', { password: PASSWORD })).status, 200);
  assert.equal((await v.api('POST', '/api/logout-everywhere', {})).status, 200);
  assert.deepEqual([(await status()).authenticated, (await status()).desktop], [true, false]);
  assert.equal((await signInWith(next)).status, 401);
});

/** A request whose body ends only when `end()` is called; gives its answer. */
function slowly(p, headers) {
  const req = http.request(v.url + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers } });
  const answer = new Promise((resolve, reject) => {
    req.on('error', reject).on('response', (res) => (res.resume(), resolve({ status: res.statusCode, cookie: res.headers['set-cookie'] })));
  });
  req.write('{"name":');
  return { end: () => (req.end('"slow"}'), answer) };
}

test('a request that was begun before the access was taken back brings nothing after it', async () => {
  await v.signIn();
  const token = await pair();
  const cookie = v.cookie();
  const begun = [slowly('/api/desktop/pair', { cookie }), slowly('/api/desktop/session', { authorization: `Bearer ${token}` }), slowly('/api/logout-everywhere', { cookie })];
  await new Promise((r) => setTimeout(r, 200)); // they have arrived
  const { id } = (await v.api('GET', '/api/devices')).body.devices.find((d) => d.platform === 'linux');
  await v.api('DELETE', `/api/devices/${id}`);
  for (const request of begun) assert.deepEqual(await request.end(), { status: 401, cookie: undefined });
  await v.signIn();
  assert.ok(!(await v.api('GET', '/api/devices')).body.devices.some((d) => d.platform === 'linux'), 'and no new entry');
});

test('removing the PC, signing out, locking, a new password: each ends its access at once', async () => {
  const gone = async (token, why) => {
    assert.equal((await signInWith(token)).status, 401, why);
  };
  const id = async () => (await v.api('GET', '/api/devices')).body.devices.find((d) => d.platform === 'linux').id;

  let token = await pair();
  assert.equal((await v.api('DELETE', `/api/devices/${await id()}`)).status, 200);
  assert.equal((await status()).authenticated, false, 'its session ends too');
  await gone(token, 'removed');

  await v.signIn();
  token = await pair();
  await v.api('POST', '/api/logout', {});
  await gone(token, 'signed out');

  // Freshly signed in, so the password was just given.
  await v.signIn();
  token = await pair();
  assert.equal((await v.api('POST', '/api/logout-everywhere', {})).status, 200);
  const after = await status();
  assert.deepEqual([after.authenticated, after.desktop], [true, false], 'this one stays, and can ask for a new token');
  await gone(token, 'signed out everywhere');

  await v.signIn();
  token = await pair();
  await v.api('POST', '/api/password', { current: PASSWORD, next: `${PASSWORD} 2` });
  await gone(token, 'a new password');
  await v.api('POST', '/api/login', { password: `${PASSWORD} 2` });
  await v.api('POST', '/api/password', { current: `${PASSWORD} 2`, next: PASSWORD });

  token = await pair();
  await v.api('POST', '/api/lock', {});
  await gone(token, 'locked');
  await v.signIn();
  assert.equal((await v.api('GET', '/api/devices')).body.devices.some((d) => d.platform === 'android'), true, 'the phone stays paired');
});

test('the page asks the app to sign in, and goes on to the password when it cannot', async () => {
  assert.equal(await signInAgain(null), false, 'a browser');
  assert.equal(await signInAgain({ version: '0.3.0' }), false, 'an app before 0.4');
  const answers = (ok) => ({ signIn() { setTimeout(() => this.onsignin(ok)); } });
  assert.equal(await signInAgain(answers(true)), true);
  assert.equal(await signInAgain(answers(false)), false);
  assert.equal(await signInAgain({ signIn() {} }, 10), false, 'no answer');
});

test('over https the installer brings the app, this address and this certificate, without SSH', { skip: process.platform !== 'linux' || process.arch !== 'x64' }, async () => {
  const { world } = v;
  await v.stop();
  process.env.VICAR_TLS = 'on';
  try {
    v = await startVicar(world, { desktopProgram: PROGRAM });
  } finally {
    process.env.VICAR_TLS = 'off';
  }
  const port = new URL(v.url).port;
  const ask = (method, p, { body, cookie } = {}) =>
    new Promise((resolve, reject) => {
      const headers = { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) };
      const req = https.request({ host: '127.0.0.1', port, path: p, method, headers, rejectUnauthorized: false }, async (res) => {
        const chunks = [];
        for await (const c of res) chunks.push(c);
        resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() });
      });
      req.on('error', reject).end(body && JSON.stringify(body));
    });
  const cookie = (await ask('POST', '/api/login', { body: { password: PASSWORD } })).headers['set-cookie'][0].split(';')[0];
  const offer = JSON.parse((await ask('GET', '/api/app/desktop', { cookie })).text);
  assert.deepEqual([offer.secure, offer.installer], [true, 'vicar-desktop-0.4.0.sh']);
  const got = await ask('GET', '/api/app/desktop/installer', { cookie });
  assert.equal(got.status, 200);
  assert.equal(got.headers['content-disposition'], 'attachment; filename="vicar-desktop-0.4.0.sh"');
  assert.doesNotMatch(got.text, /\bssh\b/);

  const home = path.join(dir, 'pc');
  const bin = path.join(dir, 'no-pacman');
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  // Everything there but pacman and sudo: a test installs no packages.
  for (const tool of ['sh', 'bash', 'uname', 'mkdir', 'rm', 'base64', 'cat', 'chmod', 'ldd', 'grep', 'mv', 'touch']) {
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (found) fs.symlinkSync(found, path.join(bin, tool));
  }
  const run = spawnSync(path.join(bin, 'sh'), { input: got.text, encoding: 'utf8', env: { HOME: home, PATH: bin } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(fs.readFileSync(path.join(home, '.local/bin/vicar-desktop')), APP);
  assert.equal(fs.readFileSync(path.join(home, '.config/vicar-desktop/url'), 'utf8'), `https://127.0.0.1:${port}\n`);
  const print = (file) => new crypto.X509Certificate(fs.readFileSync(file)).fingerprint256;
  assert.equal(print(path.join(home, '.config/vicar-desktop/cert.pem')), print(path.join(process.env.VICAR_DATA_DIR, 'tls/cert.pem')));
});
