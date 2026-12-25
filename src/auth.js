// Single-user authentication. The Vicar password both signs the user in and
// unlocks the encrypted vault, so after a restart the first login is also
// what makes remote machines available again. Sessions live in memory only.

import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { paths, readJson, writeFileAtomic } from './config.js';
import { KDF_DEFAULTS, deriveKeys, newSalt, randomToken, verifierFor, verifierMatches } from './crypto.js';
import { tr } from '../web/js/i18n.js';

const SESSION_IDLE_MS = 7 * 24 * 3600 * 1000;
const SESSION_MAX_MS = 30 * 24 * 3600 * 1000;
export const SESSION_COOKIE = 'vicar_session';
export const MIN_PASSWORD_LENGTH = 10;
const MAX_WAITING = 5; // password checks one address may have under way
const FORGET_MS = 24 * 3600 * 1000;

/** Emits 'revoked' when sessions stop counting (signed out, a new password). */
export class Auth extends EventEmitter {
  /** `kdf` overrides the key-derivation cost (tests use a cheap one). */
  constructor(vault, file = paths.auth, { kdf = KDF_DEFAULTS } = {}) {
    super();
    this.vault = vault;
    this.file = file;
    this.kdf = kdf;
    this.sessions = new Map();
    this.failures = new Map(); // ip -> { count, until, at }
    this.checks = new Map(); // ip -> { waiting, last }: password checks run one after another
  }

  isSetUp() {
    return fs.existsSync(this.file);
  }

  async setup(password) {
    if (this.isSetUp()) throw httpError(409, tr('Vicar is already set up.'));
    validatePassword(password);
    const kdf = { ...this.kdf, salt: newSalt() };
    const { vaultKey, authKey } = await deriveKeys(password, kdf);
    // Someone else may have finished setting up meanwhile.
    if (this.isSetUp()) throw httpError(409, tr('Vicar is already set up.'));
    // An orphaned vault from an earlier install cannot be opened with a new
    // password; move it aside instead of silently deleting it.
    if (this.vault.exists()) fs.renameSync(this.vault.file, `${this.vault.file}.orphaned-${Date.now()}`);
    this.vault.create(vaultKey);
    writeFileAtomic(this.file, JSON.stringify({ v: 1, kdf, verifier: verifierFor(authKey) }, null, 2));
    this.signOutAll(); // sessions from before a reset
    return this.createSession();
  }

  async login(password, ip) {
    await this.verifyPassword(password, ip);
    return this.createSession();
  }

  /** Check the password without signing in (pairing a phone). Unlocks the vault, like a login. */
  verifyPassword(password, ip) {
    return this.oneByOne(ip, async () => {
      const { vaultKey } = await this.check(password, ip, tr('Wrong password.'));
      if (!this.vault.unlocked) this.vault.unlock(vaultKey);
    });
  }

  /**
   * Password checks of one address wait for each other, so that sending many
   * at once does not get around the limit on wrong ones.
   */
  async oneByOne(ip, fn) {
    this.checkRateLimit(ip);
    const line = this.checks.get(ip) ?? { waiting: 0, last: Promise.resolve() };
    if (line.waiting >= MAX_WAITING) throw httpError(429, tr('Too many attempts. Try again in {secs}s.', { secs: 1 }));
    line.waiting += 1;
    this.checks.set(ip, line);
    const run = line.last.then(() => {
      this.checkRateLimit(ip);
      return fn();
    });
    line.last = run.catch(() => {});
    try {
      return await run;
    } finally {
      line.waiting -= 1;
      if (!line.waiting) this.checks.delete(ip);
    }
  }

  /**
   * Throws unless this is the password. A change that was cut off halfway left
   * both the old and the new one in the file (`next`): the one that opens the
   * vault counts, and the other is dropped.
   */
  async check(password, ip, wrong) {
    const stored = readJson(this.file, null);
    if (!stored) throw httpError(409, tr('Vicar is not set up yet.'));
    const { next, ...current } = stored;
    for (const entry of next ? [current, next] : [current]) {
      const keys = await deriveKeys(String(password ?? ''), entry.kdf);
      if (!verifierMatches(keys.authKey, entry.verifier)) continue;
      if (next && !this.vault.opensWith(keys.vaultKey)) continue;
      if (next) this.write(entry);
      this.failures.delete(ip);
      return keys;
    }
    this.recordFailure(ip);
    throw httpError(401, wrong);
  }

  write(entry) {
    writeFileAtomic(this.file, JSON.stringify(entry, null, 2));
  }

  changePassword(current, next, ip) {
    return this.oneByOne(ip, async () => {
      await this.check(current, ip, tr('Current password is wrong.'));
      validatePassword(next);
      this.vault.requireUnlocked();
      const kdf = { ...this.kdf, salt: newSalt() };
      const keys = await deriveKeys(next, kdf);
      const entry = { v: 1, kdf, verifier: verifierFor(keys.authKey) };
      // Two files change. Until both have, the first one knows both passwords.
      const old = readJson(this.file, null);
      this.write({ ...old, next: entry });
      try {
        this.vault.rekey(keys.vaultKey);
      } catch (err) {
        this.write(old);
        throw err;
      }
      this.write(entry);
      this.signOutAll();
      return this.createSession();
    });
  }

  /** Every browser has to sign in again. */
  signOutAll() {
    this.sessions.clear();
    this.emit('revoked');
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
    if (this.sessions.delete(token)) this.emit('revoked');
  }

  checkRateLimit(ip) {
    const f = this.failures.get(ip);
    if (f && f.until > Date.now()) {
      const secs = Math.ceil((f.until - Date.now()) / 1000);
      throw httpError(429, tr('Too many attempts. Try again in {secs}s.', { secs }));
    }
  }

  recordFailure(ip) {
    for (const [k, v] of this.failures) if (Date.now() - v.at > FORGET_MS) this.failures.delete(k);
    const f = this.failures.get(ip) ?? { count: 0, until: 0 };
    f.count += 1;
    f.at = Date.now();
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
