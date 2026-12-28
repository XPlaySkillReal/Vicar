// Up to when Vicar heard of the turns that ended on each machine, by that
// machine's own clock. What ended after it, while Vicar was not connected or
// not running, is told about when it is back (machine.js).

import { readKept, writeFileAtomic } from '../config.js';

export class Heard {
  constructor(file) {
    this.file = file;
    const kept = readKept(file, {}, (v) => v && typeof v === 'object' && !Array.isArray(v));
    this.map = new Map(Object.entries(kept));
  }

  get(id) {
    return this.map.get(id);
  }

  set(id, at) {
    this.map.set(id, at);
    writeFileAtomic(this.file, JSON.stringify(Object.fromEntries(this.map)));
  }
}
