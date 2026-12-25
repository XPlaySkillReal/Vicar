// What the orchestrator did, one line per tool call: data/audit.jsonl. Never
// shown to an agent; for you, to look up what ran, when, in which kind of
// turn, and whether you were asked.

import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from '../config.js';
import { hasSecret } from '../memory/gate.js';
import { logger } from '../log.js';

const log = logger('audit');
const MAX_BYTES = 5e6;
const MAX_ARGS = 1000;

export class Audit {
  constructor(file) {
    this.file = file;
  }

  note({ turn, tool, input, outcome, confirmed, text = '' }) {
    if (!this.file) return;
    const args = JSON.stringify(input ?? {});
    const rec = {
      at: new Date().toISOString(),
      turn: turn ?? 'none',
      tool,
      outcome, // ok | error | declined | refused
      ...(confirmed ? { confirmed } : {}),
      args: hasSecret(args) ? '(left out: looks like it contains a secret)' : args.slice(0, MAX_ARGS),
      ...(outcome === 'ok' ? {} : { text: String(text).slice(0, 300) }),
    };
    try {
      ensureDir(path.dirname(this.file));
      fs.appendFileSync(this.file, JSON.stringify(rec) + '\n', { mode: 0o600 });
      if (fs.statSync(this.file).size > MAX_BYTES) fs.renameSync(this.file, `${this.file}.1`);
    } catch (err) {
      log.warn(`not written: ${err.message}`);
    }
  }
}
