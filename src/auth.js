// Single-user authentication. The Vicar password both signs the user in and
// unlocks the encrypted vault, so after a restart the first login is also
// what makes remote machines available again. Sessions live in memory only.

import fs from 'node:fs';
import { paths, readJson, writeFileAtomic } from './config.js';
import { KDF_DEFAULTS, deriveKeys, newSalt, randomToken, verifierFor, verifierMatches } from './crypto.js';
import { tr } from '../web/js/i18n.js';

const SESSION_IDLE_MS = 7 * 24 * 3600 * 1000;
const SESSION_MAX_MS = 30 * 24 * 3600 * 1000;
export const SESSION_COOKIE = 'vicar_session';
export const MIN_PASSWORD_LENGTH = 10;

export class Auth {
  /** `kdf` overrides the key-derivation cost (tests use a cheap one). */
  constructor(vault, file = paths.auth, { kdf = KDF_DEFAULTS } = {}) {
    this.vault = vault;
    this.file = file;
    this.kdf = kdf;
    this.sessions = new Map();
    this.failures = new Map(); // ip -> { count, until }
  }

  isSetUp() {
    return fs.existsSync(this.file);
  }

  async setup(password) {
    if (this.isSetUp()) throw httpError(409, tr('Vicar is already set up.'));
    validatePassword(password);
    const kdf = { ...this.kdf, salt: newSalt() };
    const { vaultKey, authKey } = await deriveKeys(password, kdf);
    // An orphaned vault from an earlier install cannot be opened with a new
    // password; move it aside instead of silently deleting it.
    if (this.vault.exists()) fs.renameSync(this.vault.file, `${this.vault.file}.orphaned-${Date.now()}`);
    this.vault.create(vaultKey);
    writeFileAtomic(this.file, JSON.stringify({ v: 1, kdf, verifier: verifierFor(authKey) }, null, 2));
    return this.createSession();
  }

  async login(password, ip) {
    await this.verifyPassword(password, ip);
    return this.createSession();
  }

  /** Check the password without signing in (pairing a phone). Unlocks the vault, like a login. */
  async verifyPassword(password, ip) {
    this.checkRateLimit(ip);
    const stored = readJson(this.file, null);
    if (!stored) throw httpError(409, tr('Vicar is not set up yet.'));
    const { vaultKey, authKey } = await deriveKeys(String(password ?? ''), stored.kdf);
    if (!verifierMatches(authKey, stored.verifier)) {
      this.recordFailure(ip);
      throw httpError(401, tr('Wrong password.'));
    }
    this.failures.delete(ip);
    if (!this.vault.unlocked) this.vault.unlock(vaultKey);
  }

  async changePassword(current, next) {
    const stored = readJson(this.file, null);
    const { authKey } = await deriveKeys(String(current ?? ''), stored.kdf);
    if (!verifierMatches(authKey, stored.verifier)) throw httpError(401, tr('Current password is wrong.'));
    validatePassword(next);
    const kdf = { ...this.kdf, salt: newSalt() };
    const keys = await deriveKeys(next, kdf);
    this.vault.rekey(keys.vaultKey);
    writeFileAtomic(this.file, JSON.stringify({ v: 1, kdf, verifier: verifierFor(keys.authKey) }, null, 2));
    // Sign out every other session.
    this.sessions.clear();
    return this.createSession();
  }

  createSession() {
    const token = randomToken();
    const now = Date.now();
    this.sessions.set(token, { created: now, seen: now });
    return token;
  }

  validate(token) {
    if (!token) return false;
    const s = this.sessions.get(token);
    if (!s) return false;
    const now = Date.now();
    if (now - s.seen > SESSION_IDLE_MS || now - s.created > SESSION_MAX_MS) {
      this.sessions.delete(token);
      return false;
    }
    s.seen = now;
    return true;
  }

  logout(token) {
    this.sessions.delete(token);
  }

  checkRateLimit(ip) {
    const f = this.failures.get(ip);
    if (f && f.until > Date.now()) {
      const secs = Math.ceil((f.until - Date.now()) / 1000);
      throw httpError(429, tr('Too many attempts. Try again in {secs}s.', { secs }));
    }
  }

  recordFailure(ip) {
    const f = this.failures.get(ip) ?? { count: 0, until: 0 };
    f.count += 1;
    if (f.count >= 5) f.until = Date.now() + Math.min(15 * 60, 2 ** (f.count - 4)) * 1000;
    this.failures.set(ip, f);
  }
}

function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < MIN_PASSWORD_LENGTH) {
    throw httpError(400, tr('Use at least {n} characters.', { n: MIN_PASSWORD_LENGTH }));
  }
}

export function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}
