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
  vault.setSecret('anthropicApiKey', 'sk-ant-test-123456');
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
  assert.equal(again.getSecret('anthropicApiKey'), 'sk-ant-test-123456');
});

test('auth: setup, login, wrong password, rate limit, password change keeps the vault', async () => {
  const vault = new Vault(path.join(dir, 'vault.json'));
  const auth = new Auth(vault, undefined, { kdf: FAST });
  assert.equal(auth.isSetUp(), false);
  await assert.rejects(auth.setup('short'), /at least 10/);
  const token = await auth.setup('correct horse battery');
  assert.ok(auth.validate(token));
  vault.setSecret('anthropicApiKey', 'sk-ant-keepme');

  vault.lock();
  await assert.rejects(auth.login('nope nope nope', '1.2.3.4'), /wrong|incorrect/i);
  const t2 = await auth.login('correct horse battery', '1.2.3.4');
  assert.ok(auth.validate(t2));
  assert.equal(vault.getSecret('anthropicApiKey'), 'sk-ant-keepme');

  const t3 = await auth.changePassword('correct horse battery', 'a brand new passphrase');
  assert.ok(auth.validate(t3));
  assert.ok(!auth.validate(t2), 'other sessions are signed out');
  vault.lock();
  await auth.login('a brand new passphrase', '1.2.3.4');
  assert.equal(vault.getSecret('anthropicApiKey'), 'sk-ant-keepme');

  const stored = fs.readFileSync(path.join(dir, 'auth.json'), 'utf8');
  assert.ok(!stored.includes('brand new'));

  // After 5 failures the address is locked out for a while.
  vault.lock();
  for (let i = 0; i < 5; i++) await assert.rejects(auth.login('bad bad bad bad', '9.9.9.9'));
  await assert.rejects(auth.login('a brand new passphrase', '9.9.9.9'), /too many|wait|try again/i);
});

test('host key fingerprints use the OpenSSH SHA256 format', () => {
  const fp = sha256Fingerprint(Buffer.from('key'));
  assert.match(fp, /^SHA256:[A-Za-z0-9+/]{43}$/);
});
