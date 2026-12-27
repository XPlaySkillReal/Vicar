// Files you attach to a prompt: a screenshot, a log, a spec.
//
// The browser uploads each file to Vicar, which keeps it for a week in
// data/attachments/<id>/. When the prompt goes out, Vicar copies the files to
// the machine of the agent that gets them and adds their paths to the prompt:
// a terminal agent has no other way to receive a file. They go into the
// agent's working folder, under .vicar/attachments/, because agents read
// their own folder without asking (Claude Code asks before reading anything
// outside it). A .gitignore there keeps them out of the project's git.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { DATA_DIR } from './config.js';
import { runCapture } from './herdr/transports.js';
import { httpError } from './http/http.js';
import { shQuote, shWrap } from './shell.js';
import { tr } from '../web/js/i18n.js';

export const MAX_BYTES = 25 * 1024 * 1024;
export const MAX_FILES = 10;
const MAX_KEPT = 1024 ** 3; // all files together
const MAX_UPLOADS = 10; // at a time
const KEEP_MS = 7 * 24 * 3600 * 1000;
const KEEP_DAYS = 7;
const ID_RE = /^[a-f0-9]{12}$/;
/** Shown in the page as pictures; anything else is only offered as a download. */
export const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** A file name that is safe on every system and unambiguous in a prompt. */
export function safeName(name) {
  const base = String(name ?? '')
    .split(/[\\/]/)
    .pop()
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}._+-]+/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+/, '');
  if (!base) return 'file';
  if (base.length <= 80) return base;
  const ext = path.extname(base).slice(0, 12);
  return base.slice(0, 80 - ext.length) + ext;
}

function cleanType(type) {
  const t = String(type ?? '').split(';')[0].trim().toLowerCase();
  return /^[a-z]+\/[a-z0-9.+-]+$/.test(t) ? t : 'application/octet-stream';
}

/** The ids a request names: a list of distinct, well-formed ones. */
export function attachmentIds(value) {
  const list = (Array.isArray(value) ? value : value ? [value] : []).flatMap((v) => String(v).split(/[\s,]+/)).filter(Boolean);
  const ids = [...new Set(list)];
  if (ids.length > MAX_FILES) throw httpError(400, tr('At most {n} files per message.', { n: MAX_FILES }));
  return ids;
}

/** The prompt an agent gets: your text, then where the files are. */
export function withAttachments(text, placed) {
  const t = String(text ?? '').trim();
  if (!placed.length) return t;
  const note = `${tr(placed.length === 1 ? 'Attached file:' : 'Attached files:')}\n${placed.map((p) => `- ${p.path}`).join('\n')}`;
  return t ? `${t}\n\n${note}` : note;
}

export class Attachments {
  constructor({ dir = path.join(DATA_DIR, 'attachments'), maxBytes = MAX_BYTES, maxKept = MAX_KEPT, keepMs = KEEP_MS, now = Date.now } = {}) {
    this.dir = dir;
    this.maxBytes = maxBytes;
    this.maxKept = maxKept;
    this.uploads = 0;
    this.keepMs = keepMs;
    this.now = now;
  }

  /** Store an upload (a readable stream). Resolves with its description. */
  async receive(stream, { name, type } = {}) {
    this.prune();
    if (this.uploads >= MAX_UPLOADS) throw httpError(429, tr('Too many uploads at once. Try again in a moment.'));
    // Those under way count as full ones.
    if (this.kept() + (this.uploads + 1) * this.maxBytes > this.maxKept) throw httpError(507, tr('There is no room for more files. Vicar forgets them after a week.'));
    this.uploads += 1;
    try {
      return await this.store(stream, { name, type });
    } finally {
      this.uploads -= 1;
    }
  }

  /** Bytes of all files that are here. */
  kept() {
    let sum = 0;
    for (const id of fs.existsSync(this.dir) ? fs.readdirSync(this.dir) : []) sum += this.get(id)?.size ?? 0;
    return sum;
  }

  async store(stream, { name, type }) {
    const id = crypto.randomBytes(6).toString('hex');
    const folder = path.join(this.dir, id);
    await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
    const meta = { id, name: safeName(name), type: cleanType(type), size: 0, at: this.now() };
    const out = fs.createWriteStream(path.join(folder, 'data'), { mode: 0o600 });
    try {
      const { maxBytes } = this;
      await pipeline(
        stream,
        async function* counted(chunks) {
          for await (const chunk of chunks) {
            meta.size += chunk.length;
            if (meta.size > maxBytes) throw httpError(413, tr('That file is too big (at most {mb} MB).', { mb: Math.round(maxBytes / 1048576) }));
            yield chunk;
          }
        },
        out,
      );
      if (!meta.size) throw httpError(400, tr('That file is empty.'));
      await fsp.writeFile(path.join(folder, 'meta.json'), JSON.stringify(meta), { mode: 0o600 });
    } catch (err) {
      out.destroy();
      await fsp.rm(folder, { recursive: true, force: true });
      throw err;
    }
    return meta;
  }

  get(id) {
    if (!ID_RE.test(String(id))) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, id, 'meta.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  file(id) {
    return path.join(this.dir, id, 'data');
  }

  /** The stored files for these ids; throws if one is gone. */
  resolve(ids) {
    return ids.map((id) => this.get(id) ?? (() => {
      throw httpError(400, tr('An attached file is no longer there (Vicar keeps them for a week). Attach it again.'));
    })());
  }

  remove(id) {
    if (!ID_RE.test(String(id))) return false;
    fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
    return true;
  }

  /** Forget files older than a week (and uploads that never finished). */
  prune() {
    let names = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    const cutoff = this.now() - this.keepMs;
    for (const name of names) {
      if (!ID_RE.test(name)) continue;
      const meta = this.get(name);
      let at = meta?.at;
      if (!at) {
        try {
          at = fs.statSync(path.join(this.dir, name)).mtimeMs;
        } catch {
          continue;
        }
        if (this.now() - at < 3600 * 1000) continue; // still uploading, maybe
      }
      if (at < cutoff) fs.rmSync(path.join(this.dir, name), { recursive: true, force: true });
    }
  }

  /**
   * Copy files next to an agent: into `dir` (its working folder) on `machine`.
   * Resolves with each file's description plus the `path` it has there.
   */
  async deliver(ids, { machine, dir }) {
    const metas = this.resolve(ids);
    const placed = [];
    for (const meta of metas) {
      const data = await fsp.readFile(this.file(meta.id));
      const name = `${meta.id.slice(0, 6)}-${meta.name}`;
      const where = machine.kind === 'local' ? await putLocal(dir, name, data) : await putRemote(machine, dir, name, data);
      placed.push({ ...meta, path: where });
    }
    return placed;
  }
}

// --- placing files ------------------------------------------------------------

/** On this computer. */
async function putLocal(dir, name, data) {
  let base = dir ? dir.replace(/^~(?=$|[\\/])/, os.homedir()) : null;
  const usable = async (d) => {
    if (!d || !path.isAbsolute(d)) return false;
    try {
      if (!(await fsp.stat(d)).isDirectory()) return false;
      await fsp.access(d, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  };
  // A project can bring its own .vicar as a link to anywhere: never through one.
  const linked = async (d) => {
    for (const p of [path.join(d, '.vicar'), path.join(d, '.vicar', 'attachments')]) if ((await fsp.lstat(p).catch(() => null))?.isSymbolicLink()) return true;
    return false;
  };
  if (!(await usable(base)) || (await linked(base))) base = path.join(os.homedir(), '.cache', 'vicar');
  if (await linked(base)) throw new Error(tr('Vicar’s folder for attached files is a link: {dir}. Remove it first.', { dir: path.join(base, '.vicar') }));
  const folder = path.join(base, '.vicar', 'attachments');
  await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
  // 'wx': only when nothing has that name yet, a link included.
  await fsp.writeFile(path.join(base, '.vicar', '.gitignore'), '*\n', { flag: 'wx' }).catch(() => {});
  await pruneFolder(folder);
  const file = path.join(folder, name);
  await fsp.rm(file, { force: true });
  await fsp.writeFile(file, data, { mode: 0o600, flag: 'wx' });
  return file;
}

const PLACED = /^[a-f0-9]{6}-/; // what `deliver` calls them

async function pruneFolder(folder) {
  const cutoff = Date.now() - KEEP_MS;
  for (const n of await fsp.readdir(folder).catch(() => [])) {
    if (!PLACED.test(n)) continue; // not from Vicar
    const f = path.join(folder, n);
    const st = await fsp.lstat(f).catch(() => null);
    if (st?.isFile() && st.mtimeMs < cutoff) await fsp.rm(f, { force: true });
  }
}

/** The same on another machine, through its SSH connection; prints the path. */
export function placeScript(dir, name) {
  return [
    'umask 077',
    `d=${shQuote(dir ?? '')}`,
    'case "$d" in "~") d="$HOME" ;; "~/"*) d="$HOME/${d#??}" ;; esac',
    'if [ -z "$d" ] || [ ! -d "$d" ] || [ ! -w "$d" ]; then d="$HOME/.cache/vicar"; fi',
    // Never through a link a project brought along.
    'if [ -L "$d/.vicar" ] || [ -L "$d/.vicar/attachments" ]; then d="$HOME/.cache/vicar"; fi',
    'if [ -L "$d/.vicar" ] || [ -L "$d/.vicar/attachments" ]; then echo "$d/.vicar is a link" >&2; exit 1; fi',
    'a="$d/.vicar/attachments"',
    'mkdir -p "$a" || exit 1',
    '[ -e "$d/.vicar/.gitignore" ] || [ -L "$d/.vicar/.gitignore" ] || printf \'*\\n\' > "$d/.vicar/.gitignore"',
    `find "$a" -maxdepth 1 -type f -name '${'[0-9a-f]'.repeat(6)}-*' -mtime +${KEEP_DAYS} -exec rm -f {} + 2>/dev/null`,
    `f="$a/"${shQuote(name)}`,
    'rm -f "$f"',
    'cat > "$f" || exit 1',
    'printf %s "$f"',
  ].join('\n');
}

async function putRemote(machine, dir, name, data) {
  const out = await runOn(machine, placeScript(dir, name), data);
  const file = out.trim();
  if (!file.startsWith('/')) throw new Error(tr('Could not copy the file to {machine}.', { machine: machine.label }));
  return file;
}

/** Run a sh script on a machine Vicar reaches over SSH, with `input` on stdin. */
function runOn(machine, script, input, timeoutMs = 120000) {
  if (machine.kind === 'remote') return machine.exec(script, { input, timeoutMs });
  const transport = machine.transport;
  if (transport?.client) return transport.exec(shWrap(script), timeoutMs, input);
  if (machine.kind === 'openssh' && transport?.def?.target) return runCapture('ssh', [...transport.baseArgs(), transport.def.target, shWrap(script)], timeoutMs, input);
  return Promise.reject(new Error(tr('{machine} is not connected.', { machine: machine.label })));
}
