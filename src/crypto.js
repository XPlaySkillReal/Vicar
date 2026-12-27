// Key derivation and authenticated encryption used by auth.js and vault.js.
//
// One scrypt derivation of the Vicar password yields 64 bytes:
//   bytes  0..31  -> vault key (AES-256-GCM), never stored anywhere
//   bytes 32..63  -> auth key, only its SHA-256 is stored as a verifier
// So the stored verifier cannot be used to decrypt the vault, and the vault
// key exists only in memory after a successful login.

import crypto from 'node:crypto';

export const KDF_DEFAULTS = { name: 'scrypt', N: 2 ** 17, r: 8, p: 1, keyLen: 64 };

export function newSalt() {
  return crypto.randomBytes(16).toString('base64');
}

export function deriveKeys(password, kdf) {
  if (typeof password !== 'string' || password.length === 0) throw new Error('Password required');
  const salt = Buffer.from(kdf.salt, 'base64');
  const maxmem = 128 * kdf.N * kdf.r * 2 + 1024 * 1024;
  return new Promise((resolve, reject) => {
    crypto.scrypt(password.normalize('NFKC'), salt, kdf.keyLen, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem }, (err, buf) => {
      if (err) return reject(err);
      resolve({
        vaultKey: buf.subarray(0, 32),
        authKey: buf.subarray(32, 64),
      });
    });
  });
}

export function verifierFor(authKey) {
  return crypto.createHash('sha256').update(authKey).digest('base64');
}

export function verifierMatches(authKey, storedVerifier) {
  const a = Buffer.from(verifierFor(authKey), 'base64');
  const b = Buffer.from(storedVerifier, 'base64');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const AAD = Buffer.from('vicar-vault-v1');

export function encryptJson(key, value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

export function decryptJson(key, box) {
  if (!box || box.v !== 1 || box.alg !== 'aes-256-gcm') throw new Error('Unsupported vault format');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  decipher.setAAD(AAD);
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(box.data, 'base64')), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

const SEAL_AAD = Buffer.from('vicar-seal-v1');

/** A key (the vault's) sealed with another key: AES-256-GCM. */
export function sealKey(wrappingKey, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', wrappingKey, iv);
  cipher.setAAD(SEAL_AAD);
  const data = Buffer.concat([cipher.update(key), cipher.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

/** The key inside a seal; throws when the wrapping key does not fit. */
export function openSealedKey(wrappingKey, box) {
  if (!box || box.v !== 1) throw new Error('Unsupported seal');
  const decipher = crypto.createDecipheriv('aes-256-gcm', wrappingKey, Buffer.from(box.iv, 'base64'));
  decipher.setAAD(SEAL_AAD);
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(box.data, 'base64')), decipher.final()]);
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I

/** A code someone types over: "K7QM-2XRA". */
export function oneTimeCode() {
  const raw = [...crypto.randomBytes(8)].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/** A code as it is compared: without the dash, spaces and small letters. */
export const bareCode = (code) => String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export function sameCode(a, b) {
  const [x, y] = [a, b].map((c) => crypto.createHash('sha256').update(bareCode(c)).digest());
  return Boolean(bareCode(b)) && crypto.timingSafeEqual(x, y);
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256Fingerprint(buffer) {
  return 'SHA256:' + crypto.createHash('sha256').update(buffer).digest('base64').replace(/=+$/, '');
}
