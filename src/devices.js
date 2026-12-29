// Phones paired with Vicar (the Vicar app). Pairing takes a short one-time
// code shown in the web UI (or the Vicar password); the phone then gets its
// own long-lived token. Only a SHA-256 of each token is stored, so the file
// holds nothing that would let anyone in. Revoking a phone deletes its entry.
//
// The desktop app has such an entry too (platform "linux"). It gets it once
// you signed in there, and trades its token for a session (desktop.js).

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { holdsList, paths, readKept, writeFileAtomic } from './config.js';
import { bareCode, oneTimeCode } from './crypto.js';

const CODE_TTL_MS = 10 * 60 * 1000;
const UNUSED_MS = 90 * 24 * 3600 * 1000; // a phone not heard of for so long has to pair again
const TOKEN_RE = /^vd1_([a-f0-9]{12})_([A-Za-z0-9_-]{43})$/;

/** What a phone is told about, unless its owner switches it off in the app. */
export const DEFAULT_NOTIFY = {
  attention: true, // an agent or the orchestrator waits for your answer
  tasks: true, // a task the orchestrator handed to an agent is finished
  agents: false, // any agent finished its turn, also ones you prompted yourself
  replies: false, // the orchestrator answered you
  whileOpen: false, // also while the app is in front
};

const DESKTOP = 'linux';
export const isDesktop = (d) => d?.platform === DESKTOP;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest();

/**
 * A key only the phone can produce: from the secret half of its token, which
 * Vicar never stores (only a SHA-256 of it, which this cannot be made from).
 */
function phoneKey(token) {
  const m = TOKEN_RE.exec(String(token ?? ''));
  if (!m) return null;
  return Buffer.from(crypto.hkdfSync('sha256', m[2], m[1], 'vicar vault seal v1', 32));
}

export class Devices extends EventEmitter {
  constructor(file = paths.devices) {
    super();
    this.file = file;
    this.items = readKept(file, { devices: [] }, holdsList('devices')).devices;
    this.codes = new Map(); // normalized code -> expires
    this.lastSave = 0;
    this.sealed = new Set(); // phones whose seal is known to fit the open vault
  }

  /**
   * Keeps a paired phone able to open the vault, so its machines are there
   * after a restart without signing in first. While the vault is open, the
   * phone's entry gets the vault key sealed with the phone's own key (or a
   * fresh seal after a password change); while it is locked, that seal opens
   * it. Unpairing the phone deletes the seal with the entry.
   * @returns {boolean} whether this opened the vault
   */
  keepVault(device, token, vault) {
    if (!device || (vault.unlocked && this.sealed.has(device.id))) return false;
    if (!vault.unlocked && !device.vault) return false;
    const key = phoneKey(token);
    if (!key) return false;
    try {
      if (vault.unlocked) {
        if (!device.vault || !vault.sealFits(key, device.vault)) {
          device.vault = vault.seal(key);
          this.save();
        }
        this.sealed.add(device.id);
        return false;
      }
      const opened = vault.unlockSealed(key, device.vault);
      if (opened) this.sealed.add(device.id);
      return opened;
    } finally {
      key.fill(0);
    }
  }

  /** The vault key changed: every seal is old. Phones seal again on their next request. */
  forgetSeals() {
    this.sealed.clear();
    let changed = false;
    for (const d of this.items) {
      if (d.vault) changed = delete d.vault;
    }
    if (changed) this.save();
  }

  save() {
    this.lastSave = Date.now();
    writeFileAtomic(this.file, JSON.stringify({ devices: this.items }, null, 2));
  }

  /** A one-time code for pairing a phone; valid for ten minutes. */
  newPairingCode() {
    this.prune();
    const code = oneTimeCode();
    const expires = Date.now() + CODE_TTL_MS;
    this.codes.set(bareCode(code), expires);
    return { code, expires };
  }

  /** Use up a pairing code; true when it was valid. */
  consumeCode(code) {
    this.prune();
    const raw = bareCode(code);
    if (!this.codes.has(raw)) return false;
    this.codes.delete(raw);
    return true;
  }

  prune() {
    const now = Date.now();
    for (const [k, exp] of this.codes) if (exp < now) this.codes.delete(k);
  }

  /**
   * Desktop apps count as browsers: what signs every browser out (a new
   * password, "sign out everywhere", locking) takes their entries as well.
   */
  removeDesktops() {
    for (const d of this.items.filter(isDesktop)) this.remove(d.id);
  }

  /** Register a phone; returns its token (shown once, never stored). */
  add({ name, platform }) {
    const id = crypto.randomBytes(6).toString('hex');
    const secret = crypto.randomBytes(32).toString('base64url');
    const device = {
      id,
      name: String(name ?? '').trim().slice(0, 60) || 'Phone',
      platform: ['android', 'ios', DESKTOP].includes(platform) ? platform : 'other',
      tokenHash: sha256(secret).toString('hex'),
      created: Date.now(),
      lastSeen: Date.now(),
      notify: { ...DEFAULT_NOTIFY },
    };
    this.items.push(device);
    this.save();
    this.emit('change');
    return { device: publicDevice(device), token: `vd1_${id}_${secret}` };
  }

  /** The device a bearer token belongs to, or null. */
  verify(token) {
    const m = TOKEN_RE.exec(String(token ?? ''));
    if (!m) return null;
    const device = this.items.find((d) => d.id === m[1]);
    if (!device) return null;
    const want = Buffer.from(device.tokenHash, 'hex');
    if (!crypto.timingSafeEqual(sha256(m[2]), want)) return null;
    if (Date.now() - device.lastSeen > UNUSED_MS) {
      this.remove(device.id);
      return null;
    }
    device.lastSeen = Date.now();
    // Last-seen times are only a hint; don't write the file on every request.
    if (Date.now() - this.lastSave > 10 * 60 * 1000) this.save();
    return device;
  }

  get(id) {
    return this.items.find((d) => d.id === id) ?? null;
  }

  list() {
    return this.items.map(publicDevice);
  }

  remove(id) {
    const before = this.items.length;
    this.items = this.items.filter((d) => d.id !== id);
    if (this.items.length === before) return false;
    this.save();
    this.emit('removed', id);
    this.emit('change');
    return true;
  }

  /** Unpair every phone, and forget codes that were shown. */
  removeAll() {
    this.codes.clear();
    const ids = this.items.map((d) => d.id);
    if (!ids.length) return;
    this.items = [];
    this.sealed.clear();
    this.save();
    for (const id of ids) this.emit('removed', id);
    this.emit('change');
  }

  setNotify(id, patch) {
    const device = this.get(id);
    if (!device) return null;
    const next = { ...DEFAULT_NOTIFY, ...device.notify };
    for (const k of Object.keys(DEFAULT_NOTIFY)) if (typeof patch?.[k] === 'boolean') next[k] = patch[k];
    device.notify = next;
    this.save();
    this.emit('change');
    return publicDevice(device);
  }

  rename(id, name) {
    const device = this.get(id);
    if (!device) return null;
    device.name = String(name ?? '').trim().slice(0, 60) || device.name;
    this.save();
    this.emit('change');
    return publicDevice(device);
  }
}

export function publicDevice(d) {
  return { id: d.id, name: d.name, platform: d.platform, created: d.created, lastSeen: d.lastSeen, notify: { ...DEFAULT_NOTIFY, ...d.notify } };
}
