// Append-only JSON-lines files, rotated once they get big (one old file is kept).

import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from '../config.js';

export function appendJsonl(file, rec, { maxBytes = 5e6 } = {}) {
  ensureDir(path.dirname(file));
  try {
    if (fs.statSync(file).size > maxBytes) fs.renameSync(file, `${file}.1`);
  } catch {
    /* no file yet */
  }
  fs.appendFileSync(file, JSON.stringify(rec) + '\n', { mode: 0o600 });
  return rec;
}

/** The last `n` records, oldest first; a damaged line is left out. */
export function readJsonl(file, n) {
  const read = (f) => {
    let text;
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      return [];
    }
    return text.split('\n').filter(Boolean).slice(-n).flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
  };
  const now = read(file);
  return now.length >= n ? now : [...read(`${file}.1`), ...now].slice(-n);
}
