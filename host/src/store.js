// Threads on disk: threads/<id>/thread.json (what the list shows) and
// items.jsonl (the conversation; a changed item is appended again, the last
// line of an id counts).

import fs from 'node:fs';
import path from 'node:path';
import { log, readJson, stateDir, writeFileAtomic } from './util.js';

export class Store {
  constructor(dir = path.join(stateDir(), 'threads')) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  file(id, name) {
    return path.join(this.dir, id, name);
  }

  /** Every thread's meta data. */
  list() {
    const out = [];
    for (const id of fs.readdirSync(this.dir)) {
      if (!/^t_[a-z0-9]+$/.test(id)) continue;
      const meta = readJson(this.file(id, 'thread.json'), null);
      if (meta?.id === id) out.push(meta);
    }
    return out;
  }

  saveMeta(meta) {
    writeFileAtomic(this.file(meta.id, 'thread.json'), JSON.stringify(meta));
  }

  /** The items of a thread in order: Map id -> item. */
  loadItems(id) {
    const items = new Map();
    let text = '';
    try {
      text = fs.readFileSync(this.file(id, 'items.jsonl'), 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    let lines = 0;
    for (const line of text.split('\n')) {
      if (!line) continue;
      lines++;
      try {
        const item = JSON.parse(line);
        if (item.gone) items.delete(item.id);
        else items.set(item.id, item);
      } catch {
        log.warn(`${id}: a damaged line in its conversation was skipped`);
      }
    }
    if (lines > items.size * 2 + 200) writeFileAtomic(this.file(id, 'items.jsonl'), [...items.values()].map((i) => JSON.stringify(i) + '\n').join(''));
    return items;
  }

  append(id, items) {
    const file = this.file(id, 'items.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // A line cut off by a crash must not swallow the next one.
    fs.appendFileSync(file, items.map((i) => JSON.stringify(i) + '\n').join(''), { mode: 0o600 });
  }

  remove(id) {
    fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
  }
}
