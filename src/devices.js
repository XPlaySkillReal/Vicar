// Phones paired with Vicar (the Vicar app). Pairing takes a short one-time
// code shown in the web UI (or the Vicar password); the phone then gets its
// own long-lived token. Only a SHA-256 of each token is stored, so the file
// holds nothing that would let anyone in. Revoking a phone deletes its entry.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { paths, readJson, writeFileAtomic } from './config.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const CODE_TTL_MS = 10 * 60 * 1000;
const TOKEN_RE = /^vd1_([a-f0-9]{12})_([A-Za-z0-9_-]{43})$/;

/** What a phone is told about, unless its owner switches it off in the app. */
export const DEFAULT_NOTIFY = {
  attention: true, // an agent or the orchestrator waits for your answer
  tasks: true, // a task the orchestrator handed to an agent is finished
  agents: false, // any agent finished its turn, also ones you prompted yourself
  replies: false, // the orchestrator answered you
  whileOpen: false, // also while the app is in front
};

const sha256 = (s) => crypto.createHash('sha256').update(s).digest();

export class Devices extends EventEmitter {
  constructor(file = paths.devices) {
    super();
    this.file = file;
    this.items = readJson(file, { devices: [] }).devices ?? [];
    this.codes = new Map(); // normalized code -> expires
    this.lastSave = 0;
  }

  save() {
    this.lastSave = Date.now();
    writeFileAtomic(this.file, JSON.stringify({ devices: this.items }, null, 2));
  }

  /** A one-time code for pairing a phone; valid for ten minutes. */
  newPairingCode() {
    this.prune();
    const bytes = crypto.randomBytes(8);
    const raw = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
    const expires = Date.now() + CODE_TTL_MS;
    this.codes.set(raw, expires);
    return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expires };
  }

  /** Use up a pairing code; true when it was valid. */
  consumeCode(code) {
    this.prune();
    const raw = String(code ?? '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
    if (!this.codes.has(raw)) return false;
    this.codes.delete(raw);
    return true;
  }

  prune() {
    const now = Date.now();
    for (const [k, exp] of this.codes) if (exp < now) this.codes.delete(k);
  }

  /** Register a phone; returns its token (shown once, never stored). */
  add({ name, platform }) {
    const id = crypto.randomBytes(6).toString('hex');
    const secret = crypto.randomBytes(32).toString('base64url');
    const device = {
      id,
      name: String(name ?? '').trim().slice(0, 60) || 'Phone',
      platform: ['android', 'ios'].includes(platform) ? platform : 'other',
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
