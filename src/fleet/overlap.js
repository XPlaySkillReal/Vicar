// Agents that work in the same checkout at the same time, and so may change
// the same files under each other's hands. A worktree is a checkout of its own.
// git is asked once per folder where its checkout begins; on machines Vicar
// cannot run a command on, only the same folder counts.

import { EventEmitter } from 'node:events';
import { GIT, askGit } from './changes.js';
import { shFolder } from '../shell.js';
import { logger } from '../log.js';

const log = logger('overlap');
const KNOWN_MS = 10 * 60_000;

export class Overlap extends EventEmitter {
  constructor({ fleet, settleMs = 5000, now = Date.now }) {
    super();
    Object.assign(this, { fleet, settleMs, now });
    this.roots = new Map(); // "machine folder" -> { root, at }
    this.items = [];
    fleet.on('change', () => this.soon());
  }

  /** [{ id, machineId, root, sessions: [ids] }] */
  list() {
    return this.items;
  }

  /** A short turn needs no warning: look once things have settled. */
  soon() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.sync().catch((err) => log.warn(err.message));
    }, this.settleMs);
    this.timer.unref?.();
  }

  stop() {
    clearTimeout(this.timer);
  }

  async sync() {
    const busy = this.fleet.sessions().filter((s) => s.agent && s.cwd && (s.status === 'working' || s.status === 'blocked'));
    const groups = new Map();
    await Promise.all(
      busy
        .filter((s) => busy.some((o) => o !== s && o.machineId === s.machineId))
        .map(async (s) => {
          const root = await this.rootOf(s);
          if (!root) return;
          const key = `${s.machineId} ${root}`;
          if (!groups.has(key)) groups.set(key, { id: key, machineId: s.machineId, root, sessions: [] });
          groups.get(key).sessions.push(s.id);
        }),
    );
    const next = [...groups.values()].filter((g) => g.sessions.length > 1).map((g) => ({ ...g, sessions: g.sessions.sort() })).sort((a, b) => a.id.localeCompare(b.id));
    if (JSON.stringify(next) === JSON.stringify(this.items)) return;
    const had = new Map(this.items.map((g) => [g.id, g.sessions]));
    this.items = next;
    this.emit('change', next);
    for (const g of next) if (g.sessions.some((id) => !had.get(g.id)?.includes(id))) this.emit('new', g);
  }

  /** Where the checkout begins that a session works in; null when it is in none. */
  async rootOf({ machineId, cwd }) {
    const key = `${machineId} ${cwd}`;
    const known = this.roots.get(key);
    if (known && this.now() - known.at < KNOWN_MS) return known.root;
    const machine = this.fleet.get(machineId);
    let root;
    if (!machine || machine.def?.kind === 'openssh') root = cwd;
    else {
      try {
        const out = await askGit(machine, cwd, `cd ${shFolder(cwd)} 2>/dev/null || exit 3; ${GIT} rev-parse --show-toplevel 2>/dev/null; exit 0`);
        root = out.replace(/\n$/, '') || null;
      } catch (err) {
        log.debug(`${cwd}: ${err.message}`);
        return null; // away right now: asked again next time
      }
    }
    if (this.roots.size > 500) this.roots.clear();
    this.roots.set(key, { root, at: this.now() });
    return root;
  }
}
