import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = dir;
const { deriveKeys, encryptJson, decryptJson, verifierFor, verifierMatches, newSalt, sha256Fingerprint } = await import('../src/crypto.js');
const { Vault } = await import('../src/vault.js');
const { Auth } = await import('../src/auth.js');

// Cheaper scrypt parameters keep the crypto tests fast.
const FAST = { name: 'scrypt', N: 2 ** 12, r: 8, p: 1, keyLen: 64 };

test('key derivation is deterministic and splits vault and auth keys', async () => {
  const kdf = { ...FAST, salt: newSalt() };
  const a = await deriveKeys('correct horse battery', kdf);
  const b = await deriveKeys('correct horse battery', kdf);
  const c = await deriveKeys('wrong horse battery', kdf);
  assert.deepEqual(a.vaultKey, b.vaultKey);
  assert.notDeepEqual(a.vaultKey, a.authKey);
  assert.ok(verifierMatches(b.authKey, verifierFor(a.authKey)));
  assert.ok(!verifierMatches(c.authKey, verifierFor(a.authKey)));
});

test('the verifier does not reveal the vault key', async () => {
  const kdf = { ...FAST, salt: newSalt() };
  const k = await deriveKeys('correct horse battery', kdf);
  const v = Buffer.from(verifierFor(k.authKey), 'base64');
  assert.ok(!v.equals(k.vaultKey.subarray(0, v.length)));
});

test('AES-GCM boxes round-trip and detect tampering', async () => {
  const { vaultKey } = await deriveKeys('pw-pw-pw-pw', { ...FAST, salt: newSalt() });
  const box = encryptJson(vaultKey, { secret: 'hunter2' });
  assert.equal(box.alg, 'aes-256-gcm');
  assert.ok(!JSON.stringify(box).includes('hunter2'));
  assert.deepEqual(decryptJson(vaultKey, box), { secret: 'hunter2' });
  const bad = { ...box, data: Buffer.from(Buffer.from(box.data, 'base64').map((b, i) => (i === 0 ? b ^ 1 : b))).toString('base64') };
  assert.throws(() => decryptJson(vaultKey, bad));
  const { vaultKey: other } = await deriveKeys('other-password', { ...FAST, salt: newSalt() });
  assert.throws(() => decryptJson(other, box));
});

test('vault never writes secrets in plain text', async () => {
  const file = path.join(dir, 'v1.json');
  const { vaultKey } = await deriveKeys('pw-pw-pw-pw', { ...FAST, salt: newSalt() });
  const vault = new Vault(file);
  vault.create(vaultKey);
  vault.saveMachine({
    id: 'm1',
    label: 'box',
    kind: 'ssh',
    host: 'example.internal',
    username: 'deploy',
    auth: { type: 'password', password: 'S3cr3t-P4ss' },
  });
  vault.setKey('spare', { privateKey: 'sk-ant-test-123456' });
  vault.setKey('default', { privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA', publicKey: 'ssh-ed25519 AAAA vicar' });
  const raw = fs.readFileSync(file, 'utf8');
  for (const needle of ['S3cr3t-P4ss', 'sk-ant-test', 'example.internal', 'deploy', 'PRIVATE KEY']) {
    assert.ok(!raw.includes(needle), `vault file leaks ${needle}`);
  }
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  vault.lock();
  assert.throws(() => vault.listMachines(), /locked/);
  const again = new Vault(file);
  again.unlock(vaultKey);
  assert.equal(again.getMachine('m1').auth.password, 'S3cr3t-P4ss');
  assert.equal(again.getKey('spare').privateKey, 'sk-ant-test-123456');
});

test('auth: setup, login, wrong password, rate limit, password change keeps the vault', async () => {
  const vault = new Vault(path.join(dir, 'vault.json'));
  const auth = new Auth(vault, undefined, { kdf: FAST });
  assert.equal(auth.isSetUp(), false);
  const code = auth.setupCode();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(new Auth(vault, undefined, { kdf: FAST }).setupCode(), code, 'the same after a restart, until it is used');
  for (const wrong of [undefined, '', 'AAAA-AAAA']) await assert.rejects(auth.setup('correct horse battery', wrong, '8.8.8.8'), /not the setup code/);
  await assert.rejects(auth.setup('short', code), /at least 10/);
  const token = await auth.setup('correct horse battery', code.toLowerCase().replace('-', ' '));
  assert.equal(auth.setupCode(), null);
  assert.ok(auth.validate(token));
  vault.setKey('spare', { privateKey: 'sk-ant-keepme' });

  vault.lock();
  await assert.rejects(auth.login('nope nope nope', '1.2.3.4'), /wrong|incorrect/i);
  const t2 = await auth.login('correct horse battery', '1.2.3.4');
  assert.ok(auth.validate(t2));
  assert.equal(vault.getKey('spare').privateKey, 'sk-ant-keepme');

  const t3 = await auth.changePassword('correct horse battery', 'a brand new passphrase');
  assert.ok(auth.validate(t3));
  assert.ok(!auth.validate(t2), 'other sessions are signed out');
  vault.lock();
  await auth.login('a brand new passphrase', '1.2.3.4');
  assert.equal(vault.getKey('spare').privateKey, 'sk-ant-keepme');

  const stored = fs.readFileSync(path.join(dir, 'auth.json'), 'utf8');
  assert.ok(!stored.includes('brand new'));

  // After 5 failures the address is locked out for a while.
  vault.lock();
  for (let i = 0; i < 5; i++) await assert.rejects(auth.login('bad bad bad bad', '9.9.9.9'));
  await assert.rejects(auth.login('a brand new passphrase', '9.9.9.9'), /too many|wait|try again/i);
});

test('password checks: a few at a time from everywhere, and an IPv6 network counts as one', async () => {
  const at = tempDir();
  const auth = new Auth(new Vault(path.join(at, 'vault.json')), path.join(at, 'auth.json'), { kdf: FAST });
  await auth.setup('correct horse battery', auth.setupCode());
  let most = 0;
  const real = auth.derive;
  auth.derive = function (...a) {
    const p = real.apply(this, a);
    most = Math.max(most, this.busy);
    return p;
  };
  const got = await Promise.allSettled(Array.from({ length: 60 }, (_, i) => auth.login('correct horse battery', `10.0.0.${i}`)));
  assert.equal(most, 2);
  assert.equal(got.filter((r) => r.status === 'fulfilled').length, 22, 'two at once and twenty in line');
  assert.ok(got.filter((r) => r.status === 'rejected').every((r) => r.reason.status === 429));
  assert.equal(auth.busy, 0);
  for (let i = 0; i < 5; i++) await assert.rejects(auth.login('bad bad bad bad', `2001:db8:1:2::${i}`), /Wrong/);
  await assert.rejects(auth.login('correct horse battery', '2001:db8:1:2:ffff::1'), /Too many/);
  await auth.login('correct horse battery', '2001:db8:1:3::1');
});

test('host key fingerprints use the OpenSSH SHA256 format', () => {
  const fp = sha256Fingerprint(Buffer.from('key'));
  assert.match(fp, /^SHA256:[A-Za-z0-9+/]{43}$/);
});

test('a paired phone opens the vault after a restart with its own key; nothing on disk opens it', async () => {
  const { Devices, publicDevice } = await import('../src/devices.js');
  const file = path.join(dir, 'v-phone.json');
  const { vaultKey } = await deriveKeys('pw-pw-pw-pw', { ...FAST, salt: newSalt() });
  const vault = new Vault(file);
  vault.create(vaultKey);
  vault.saveMachine({ id: 'm1', label: 'box', kind: 'ssh', host: 'example.internal', username: 'deploy', auth: { type: 'password', password: 'S3cr3t-P4ss' } });
  const devicesFile = path.join(dir, 'devices-phone.json');
  const devices = new Devices(devicesFile);
  const { device, token } = devices.add({ name: 'Pixel', platform: 'android' });
  const entry = devices.get(device.id);

  // While the vault is open the phone's entry gets the sealed key, once.
  assert.equal(devices.keepVault(entry, token, vault), false);
  const seal = entry.vault;
  assert.ok(seal?.data);
  devices.keepVault(entry, token, vault);
  assert.equal(entry.vault, seal, 'sealed once while it fits');
  assert.equal(publicDevice(entry).vault, undefined, 'the seal is never handed out');
  const raw = fs.readFileSync(devicesFile, 'utf8');
  assert.ok(!raw.includes(vaultKey.toString('base64')) && !raw.includes(vaultKey.toString('hex')));
  assert.ok(!raw.includes(token.split('_').slice(2).join('_')), 'the token secret is not stored');

  // A restart: everything read from disk again, the vault locked.
  vault.lock();
  const vault2 = new Vault(file);
  const devices2 = new Devices(devicesFile);
  const entry2 = devices2.get(device.id);
  // Another phone's token (or a forged one) does not open it.
  const other = devices2.add({ name: 'Other', platform: 'ios' });
  assert.equal(devices2.keepVault(devices2.get(other.device.id), other.token, vault2), false);
  const forged = token.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
  assert.equal(devices2.keepVault(entry2, forged, vault2), false);
  assert.equal(vault2.unlocked, false);
  // The phone's own token does.
  assert.equal(devices2.keepVault(entry2, token, vault2), true);
  assert.equal(vault2.getMachine('m1').auth.password, 'S3cr3t-P4ss');

  // A new password: every seal is old and goes; the phone seals again on its next request.
  vault2.on('rekeyed', () => devices2.forgetSeals());
  const { vaultKey: next } = await deriveKeys('new-pw-new-pw', { ...FAST, salt: newSalt() });
  vault2.rekey(next);
  assert.equal(devices2.get(device.id).vault, undefined);
  devices2.keepVault(entry2, token, vault2);
  vault2.lock();
  const vault3 = new Vault(file);
  assert.equal(devices2.keepVault(entry2, token, vault3), true);
  assert.equal(vault3.listMachines().length, 1);

  // A wrong key leaves a locked vault locked (and usable with the right one).
  const vault4 = new Vault(file);
  assert.throws(() => vault4.unlock(vaultKey));
  assert.equal(vault4.unlocked, false);
  vault4.unlock(next);
  assert.equal(vault4.unlocked, true);

  // Unpairing deletes the seal with the entry.
  devices2.remove(device.id);
  assert.ok(!fs.readFileSync(devicesFile, 'utf8').includes(seal.data));
});
