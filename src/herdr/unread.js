// Which sessions have an answer you have not read yet.
//
// herdr knows "done" (finished out of view) and "idle". That is not enough
// here: opening a session in Vicar does not change its "done", and the pane
// that has herdr's focus goes straight to "idle", whether or not anybody is
// looking. So Vicar keeps its own note, the same for all your devices:
//
// - A turn that ends is unread, until a browser shows the session (`seen`),
//   the agent works again, or you look at it in herdr (its "done" turns "idle").
// - The note is on disk with herdr's counter of status changes, so a restart
//   neither brings back what you read nor hides what finished meanwhile.

import { paths, readKept, writeFileAtomic } from '../config.js';
import { logger } from '../log.js';

const log = logger('unread');

export class Unread {
  constructor({ fleet, file = paths.unread }) {
    this.fleet = fleet;
    this.file = file;
    this.notes = new Map(); // session id -> { unread, seq }
    this.old = new Set(); // read from disk, not yet compared with herdr
    try {
      for (const [id, n] of Object.entries(readKept(file, {}, (v) => v && typeof v === 'object'))) {
        this.notes.set(id, { unread: Boolean(n.unread), seq: n.seq ?? null });
        this.old.add(id);
      }
    } catch (err) {
      log.warn(err.message);
    }
    this.saved = this.text();
    fleet.unreadOf = (machine, agent) => this.of(machine, agent);
    fleet.on('agent-status', ({ session, from, to }) => this.turn(session.id, from, to));
    fleet.on('change', () => this.sync());
  }

  /** Is the last answer of this agent unread? */
  of(machine, agent) {
    const status = agent.agent_status;
    if (status !== 'done' && status !== 'idle') return false;
    const id = `${machine.id}/${agent.pane_id}`;
    const note = this.notes.get(id);
    if (note && !(this.old.has(id) && note.seq !== (agent.state_change_seq ?? null))) return note.unread;
    return status === 'done'; // nothing noted: herdr's word
  }

  turn(id, from, to) {
    this.old.delete(id);
    if (to === 'done' || (to === 'idle' && from === 'working')) this.notes.set(id, { unread: true, seq: null });
    else this.notes.delete(id);
    this.sync();
  }

  /** You have it on your screen. */
  seen(id) {
    const { machine, paneId } = this.fleet.locate(String(id ?? ''));
    const agent = machine?.snapshot.agents.find((a) => a.pane_id === paneId);
    if (!agent || !this.of(machine, agent)) return;
    this.old.delete(id);
    this.notes.set(id, { unread: false, seq: null });
    this.sync();
    this.fleet.scheduleChange();
  }

  /** Bring the notes up to herdr's state: its counter, panes that are gone. */
  sync() {
    for (const [id, note] of this.notes) {
      const slash = id.indexOf('/');
      const machine = this.fleet.get(id.slice(0, slash));
      if (machine?.status !== 'online') continue; // comes back
      const agent = machine.snapshot.agents.find((a) => a.pane_id === id.slice(slash + 1));
      const seq = agent?.state_change_seq ?? null;
      if (!agent || (this.old.has(id) && note.seq !== seq)) this.notes.delete(id);
      else note.seq = seq;
      this.old.delete(id);
    }
    const text = this.text();
    if (text === this.saved) return;
    this.saved = text;
    try {
      writeFileAtomic(this.file, text);
    } catch (err) {
      log.warn(`saving failed: ${err.message}`);
    }
  }

  text() {
    return JSON.stringify(Object.fromEntries(this.notes));
  }
}
