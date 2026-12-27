// `vicar backup` and `vicar restore`: everything in the data folder that
// cannot be downloaded again, in one file encrypted with a password of its
// own. It holds more than the vault does: the SSH keys in remote/ and the
// certificate's key lie unencrypted in the data folder.
//
// The file: MAGIC, one line of JSON (how the key is made), then AES-256-GCM
// over the gzipped list of files, and its tag. The JSON line is authenticated.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { DATA_DIR, ensureDir } from './config.js';
import { KDF_DEFAULTS, deriveKeys, newSalt } from './crypto.js';

const MAGIC = 'VICAR-BACKUP-1\n';
const TAG = 16;
export const MIN_PASSWORD = 10;
// Downloaded again, only for this run, or a copy already.
const LEFT_OUT = /^(voice|run|attachments|setup-code|vicar\.pid|before-restore-.*|restoring-.*|.*\.tmp|.*\.damaged-.*)$/;
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

function filesIn(dir, skipped, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const at = rel ? `${rel}/${e.name}` : e.name;
    if (rel ? /\.(tmp$|damaged-)/.test(e.name) : LEFT_OUT.test(e.name)) continue;
    if (e.isDirectory()) out.push(...filesIn(dir, skipped, at));
    else if (e.isFile()) out.push(at);
    else skipped.push(at); // a link: what it points to is not Vicar's to copy
  }
  return out.sort();
}

async function keyOf(password, kdf) {
  return (await deriveKeys(password, kdf)).vaultKey;
}

/** Writes the backup to `file`, which must not exist yet. Gives what is in it. */
export async function backup(file, password, dir = DATA_DIR) {
  if (String(password ?? '').length < MIN_PASSWORD) throw new Error(`The backup needs a password of at least ${MIN_PASSWORD} characters.`);
  if (fs.existsSync(file)) throw new Error(`${file} is already there.`);
  if (!fs.existsSync(dir)) throw new Error(`There is no data folder ${dir}.`);
  const skipped = [];
  const names = filesIn(dir, skipped);
  if (!names.length) throw new Error(`There is nothing to back up in ${dir}.`);
  const files = names.map((name) => ({ name, mode: fs.statSync(path.join(dir, name)).mode & 0o777, data: fs.readFileSync(path.join(dir, name)).toString('base64') }));
  const kdf = { ...KDF_DEFAULTS, salt: newSalt() };
  const iv = crypto.randomBytes(12);
  const head = Buffer.from(`${MAGIC}${JSON.stringify({ at: new Date().toISOString(), kdf, iv: iv.toString('base64') })}\n`);
  const cipher = crypto.createCipheriv('aes-256-gcm', await keyOf(password, kdf), iv);
  cipher.setAAD(head);
  const body = Buffer.concat([cipher.update(await gzip(JSON.stringify({ files }))), cipher.final()]);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, Buffer.concat([head, body, cipher.getAuthTag()]), { mode: 0o600, flag: 'wx' });
    fs.linkSync(tmp, file); // unlike a rename, never over a file that appeared meanwhile
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return { files: names, skipped, bytes: fs.statSync(file).size };
}

/** The files of a backup, or an error for a wrong password or a damaged file. */
export async function openBackup(file, password) {
  const raw = fs.readFileSync(file);
  const end = raw.indexOf('\n', MAGIC.length);
  if (raw.subarray(0, MAGIC.length).toString() !== MAGIC || end < 0) throw new Error(`${file} is not a Vicar backup.`);
  const head = raw.subarray(0, end + 1);
  const { at, kdf, iv } = JSON.parse(raw.subarray(MAGIC.length, end).toString());
  // The line is only authenticated once the key is made: no more work than Vicar itself asks for.
  if (kdf?.name !== 'scrypt' || !(kdf.N <= KDF_DEFAULTS.N && kdf.r <= KDF_DEFAULTS.r && kdf.p <= KDF_DEFAULTS.p) || kdf.keyLen !== KDF_DEFAULTS.keyLen) throw new Error(`${file} is not a Vicar backup this version can read.`);
  const decipher = crypto.createDecipheriv('aes-256-gcm', await keyOf(password, kdf), Buffer.from(iv, 'base64'));
  decipher.setAAD(head);
  decipher.setAuthTag(raw.subarray(raw.length - TAG));
  let packed;
  try {
    packed = Buffer.concat([decipher.update(raw.subarray(end + 1, raw.length - TAG)), decipher.final()]);
  } catch {
    throw new Error('The password is wrong, or the backup is damaged.');
  }
  const { files } = JSON.parse((await gunzip(packed)).toString());
  for (const f of files) if (!safeName(f.name)) throw new Error(`The backup names a file outside the data folder: ${JSON.stringify(f.name)}`);
  return { at, files };
}

const safeName = (name) => typeof name === 'string' && !name.includes('\0') && !(path.sep === '\\' && name.includes('\\')) && name.split('/').every((p) => p && p !== '.' && p !== '..') && !LEFT_OUT.test(name.split('/')[0]);

/**
 * Puts a backup in the place of what is there. All of it is written next to
 * the old files first; those are kept in `before-restore-<time>`. Speech
 * models and uploads stay where they are.
 */
export async function restore(file, password, dir = DATA_DIR) {
  const { at, files } = await openBackup(file, password);
  ensureDir(dir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fresh = path.join(dir, `restoring-${stamp}`);
  const old = path.join(dir, `before-restore-${stamp}`);
  try {
    for (const f of files) {
      const to = path.join(fresh, f.name);
      ensureDir(path.dirname(to));
      fs.writeFileSync(to, Buffer.from(f.data, 'base64'), { mode: f.mode & 0o700 });
    }
    const there = fs.readdirSync(dir).filter((n) => !LEFT_OUT.test(n));
    if (there.length) ensureDir(old);
    const moved = [];
    try {
      for (const n of there) {
        fs.renameSync(path.join(dir, n), path.join(old, n));
        moved.push([path.join(old, n), path.join(dir, n)]);
      }
      for (const n of fs.readdirSync(fresh)) {
        fs.renameSync(path.join(fresh, n), path.join(dir, n));
        moved.push([path.join(dir, n), path.join(fresh, n)]);
      }
    } catch (err) {
      for (const [from, to] of moved.reverse()) fs.renameSync(from, to);
      throw err;
    }
    return { at, files: files.length, old: there.length ? old : null };
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
  }
}

// --- is Vicar running? ------------------------------------------------------------

const pidFile = (dir) => path.join(dir, 'vicar.pid');

export function noteRunning(dir = DATA_DIR) {
  fs.writeFileSync(pidFile(dir), String(process.pid), { mode: 0o600 });
}

export function noteStopped(dir = DATA_DIR) {
  if (runningPid(dir) === process.pid) fs.rmSync(pidFile(dir), { force: true });
}

/** The process that uses this data folder now, or null. A running Vicar would write over what is restored. */
export function runningPid(dir = DATA_DIR) {
  let pid;
  try {
    pid = Number(fs.readFileSync(pidFile(dir), 'utf8'));
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (err) {
    return err.code === 'EPERM' ? pid : null;
  }
}
