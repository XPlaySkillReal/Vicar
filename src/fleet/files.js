// Files of a project by a part of their name, for "@" in a message box. The
// list comes from git (new files too, ignored ones not), or from a short look
// around where there is no repository, and is kept for a moment.

import { shFolder } from '../shell.js';
import { tr } from '../../web/js/i18n.js';
import { GIT } from './changes.js';

const KEEP_MS = 20_000;
const MAX_KEPT = 20;
const MAX_LIST = 4_000_000; // bytes
const FOUND = 8;

const script = (dir) =>
  [
    'export GIT_OPTIONAL_LOCKS=0 LC_ALL=C',
    `cd ${shFolder(dir)} 2>/dev/null || exit 3`,
    `if ${GIT} rev-parse --is-inside-work-tree >/dev/null 2>&1; then ${GIT} ls-files -co --exclude-standard -z`,
    "else find . -maxdepth 5 \\( -name '.?*' -o -name node_modules \\) -prune -o -type f -print0 2>/dev/null; fi | head -c " + MAX_LIST,
    'exit 0',
  ].join('\n');

/** Better first: the name starts with it, has it, or the path does; then the shorter path. */
export function rankFiles(files, query, max = FOUND) {
  const q = query.toLowerCase();
  const hits = [];
  for (const f of files) {
    const path = f.toLowerCase();
    const at = path.indexOf(q);
    if (at < 0) continue;
    const name = path.slice(path.lastIndexOf('/') + 1);
    hits.push({ f, score: name.startsWith(q) ? 0 : name.includes(q) ? 1 : 2 });
  }
  return hits.sort((a, b) => a.score - b.score || a.f.length - b.f.length || a.f.localeCompare(b.f)).slice(0, max).map((x) => x.f);
}

export class ProjectFiles {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.kept = new Map(); // "machine folder" -> { at, list: Promise<string[]> }
  }

  list(machine, dir) {
    const key = `${machine.id} ${dir}`;
    const hit = this.kept.get(key);
    if (hit && this.now() - hit.at < KEEP_MS) return hit.list;
    const list = machine.exec(script(dir)).then(
      (out) => {
        const all = out.split('\0');
        all.pop(); // nothing, or a name that was cut off
        return [...new Set(all.map((f) => f.replace(/^\.\//, '')))].filter((f) => f && !/[\x00-\x1f\x7f]/.test(f));
      },
      (err) => {
        this.kept.delete(key);
        throw (err.exitCode ?? err.code) === 3 ? new Error(tr('The folder {dir} is not there.', { dir })) : err;
      },
    );
    this.kept.delete(key);
    this.kept.set(key, { at: this.now(), list });
    if (this.kept.size > MAX_KEPT) this.kept.delete(this.kept.keys().next().value);
    return list;
  }

  async find(machine, dir, query) {
    return rankFiles(await this.list(machine, dir), query.slice(0, 200));
  }
}
