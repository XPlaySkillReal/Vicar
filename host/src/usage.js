// What the agents used, one line per turn and model, for the usage page.

import fs from 'node:fs';
import path from 'node:path';
import { log, stateDir } from './util.js';

const DAY = 86_400_000;

export class UsageLog {
  constructor(file = path.join(stateDir(), 'usage.jsonl')) {
    this.file = file;
    this.records = null;
  }

  load() {
    if (this.records) return this.records;
    this.records = [];
    let text = '';
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      /* none yet */
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        this.records.push(JSON.parse(line));
      } catch {
        log.warn('a damaged line in usage.jsonl was skipped');
      }
    }
    return this.records;
  }

  add(record) {
    this.load().push(record);
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(this.file, JSON.stringify(record) + '\n', { mode: 0o600 });
  }

  /**
   * Sums since `since`, per day (in the minutes `offset` from UTC that the
   * reader lives in), agent, model and project.
   */
  stats({ since = Date.now() - 30 * DAY, offset = 0 } = {}) {
    const rows = new Map();
    for (const r of this.load()) {
      if (r.at < since) continue;
      const day = new Date(r.at - offset * 60_000).toISOString().slice(0, 10);
      const key = [day, r.agent, r.model, r.cwd].join('\0');
      const row = rows.get(key) ?? { day, agent: r.agent, model: r.model, cwd: r.cwd, turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
      row.turns++;
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'cost']) row[k] += r[k] ?? 0;
      if (r.cost === undefined) row.unpriced = true;
      rows.set(key, row);
    }
    return [...rows.values()];
  }
}
