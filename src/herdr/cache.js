// Is a Claude session's prompt cache still warm? Vicar measures it itself
// instead of believing the lifetime Claude Code notes in its transcript:
//
// - When the cache was last used: Vicar's own clock, when it sees the agent's
//   turn end. It is kept on disk, so a restart does not lose it.
// - How long it lives: after every pause, whether the next request still found
//   the conversation in the cache (tokens read) or had to write it again. Pauses
//   that hit and pauses that missed enclose the lifetime, per machine.
//
// Only tokens that were read and written come from the transcript, never its
// timestamps or its stated lifetime. Nothing is sent to find out.

import { EventEmitter } from 'node:events';
import { paths, readKept, writeFileAtomic } from '../config.js';
import { transcriptRef } from './transcript.js';
import { logger } from '../log.js';

const log = logger('cache');
const WINDOWS = [256 << 10, 4 << 20]; // bytes from the end of the transcript
const FIRST_ANSWER = 2 << 20; // bytes after a pause in which its first answer is looked for
const SETTLE_MS = 1200; // the last lines are written a moment after the status changes
const RETRY_MS = 30000;
const MINUTE = 60e3;

export const START_LIFETIME = 60 * MINUTE; // until measurements say otherwise
const MIN_PAUSE = 2 * MINUTE; // shorter ones say nothing about the lifetime
const MIN_TOKENS = 40000; // below, what all sessions share (tools, instructions) looks like a hit
const CONTRADICTION = 1.5; // how much must speak against the start value (one odd miss does not)
const SAMPLES = 60;
const HALF_LIFE = 15; // samples; the lifetime can change with the login or plan
const SEEN = 300;

/** The transcript's entries that count, parsed, newest first or oldest first. */
function* entries(data, { reverse = false } = {}) {
  const lines = String(data).split('\n');
  if (reverse) lines.reverse();
  for (const line of lines) {
    if (!line.includes('"usage"') && !line.includes('compact_boundary')) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // cut off by the window, or still being written
    }
    if (e.isSidechain) continue;
    if (e.type === 'system' && e.subtype === 'compact_boundary') yield { compacted: true };
    const u = e.type === 'assistant' ? e.message?.usage : null;
    const read = u?.cache_read_input_tokens ?? 0;
    const written = u?.cache_creation_input_tokens ?? 0;
    if (read + written) yield { read, tokens: read + written + (u.input_tokens ?? 0), model: e.message.model ?? null, answer: e.message.id ?? e.uuid ?? null };
  }
}

/** The last answer in a piece of transcript: { tokens, model, answer }, { compacted } or null. */
export function lastAnswer(data) {
  for (const { read, ...e } of entries(data, { reverse: true })) return e;
  return null;
}

/** Did the first request after a pause find the conversation in the cache? true | false | null (cannot tell). */
export function foundInCache(data, { tokens, model }) {
  if (tokens < MIN_TOKENS) return null;
  for (const e of entries(data)) {
    if (e.compacted || e.model !== model) return null; // the cache would have missed anyway
    if (e.read >= tokens * 0.8) return true;
    return e.read < tokens * 0.5 ? false : null;
  }
  return null;
}

/**
 * How long the cache lives, from measured pauses [{ ms, hit }] (oldest first):
 * the limit that contradicts the fewest, newer ones counting more. The start
 * value stays until the measurements clearly speak against it.
 */
export function lifetimeFrom(samples) {
  const list = samples.map((s, i) => ({ ...s, w: 0.5 ** ((samples.length - 1 - i) / HALF_LIFE) }));
  const against = (t) => list.reduce((n, s) => n + (s.hit !== s.ms <= t ? s.w : 0), 0);
  const edges = [...new Set([0, ...list.map((s) => s.ms)])].sort((a, b) => a - b);
  let best = null;
  edges.forEach((from, i) => {
    const to = edges[i + 1] ?? from;
    const t = Math.max(MINUTE, (from + to) / 2);
    const n = against(from);
    if (!best || n < best.n - 1e-9 || (n < best.n + 1e-9 && Math.abs(t - START_LIFETIME) < Math.abs(best.t - START_LIFETIME))) best = { n, t };
  });
  return against(START_LIFETIME) - best.n > CONTRADICTION ? best.t : START_LIFETIME;
}

export class CacheWatch extends EventEmitter {
  constructor({ fleet, file = paths.cache, settleMs = SETTLE_MS, now = Date.now }) {
    super();
    this.fleet = fleet;
    this.file = file;
    this.settleMs = settleMs;
    this.now = now;
    this.sessions = new Map(); // session id -> see sync()
    const kept = readKept(file, {}, (v) => v && typeof v === 'object');
    this.samples = kept.samples ?? {}; // machine id -> [{ ms, hit, at }], oldest first
    this.seen = kept.seen ?? {}; // conversation id -> { used, answer }
    fleet.on('change', () => this.sync());
  }

  /** { tokens, used, estimated, lifetime, measured, expiresAt } or null when Vicar does not know. */
  get(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s?.info || !s.used) return null;
    const samples = this.samples[s.machineId] ?? [];
    const lifetime = lifetimeFrom(samples);
    return { tokens: s.info.tokens, used: s.used, estimated: s.estimated, lifetime, measured: samples.length, expiresAt: s.used + lifetime };
  }

  list() {
    const out = {};
    for (const id of this.sessions.keys()) {
      const c = this.get(id);
      if (c) out[id] = c;
    }
    return out;
  }

  sync() {
    const seen = new Set();
    let changed = false;
    for (const machine of this.fleet.list()) {
      const online = machine.status === undefined || machine.status === 'online';
      for (const agent of machine.snapshot?.agents ?? []) {
        const ref = transcriptRef(machine, agent);
        if (!ref) continue;
        const id = `${machine.id}/${agent.pane_id}`;
        seen.add(id);
        const status = agent.agent_status;
        const s = this.sessions.get(id);
        if (s?.ref.id !== ref.id) {
          // New here, or a fresh conversation in the same pane (/clear).
          if (s) clearTimeout(s.timer);
          if (s?.info) changed = true;
          const fresh = { machineId: machine.id, ref, status, online, info: null, used: 0, estimated: false, size: 0, file: null, pause: null, ended: null, failedAt: 0, timer: null };
          this.sessions.set(id, fresh);
          this.later(id, fresh, 0);
          continue;
        }
        s.ref = ref;
        const back = online && !s.online; // turns may have been missed meanwhile
        s.online = online;
        if (s.status !== status) {
          if (status === 'working') this.turnStarts(s);
          else if (s.status === 'working') {
            this.turnEnds(s);
            changed = true;
          }
          s.status = status;
          if (status !== 'working') this.later(id, s, this.settleMs);
        } else if (back || (s.failedAt && this.now() - s.failedAt > RETRY_MS)) this.later(id, s, this.settleMs);
      }
    }
    for (const [id, s] of this.sessions) {
      if (seen.has(id)) continue;
      clearTimeout(s.timer);
      this.sessions.delete(id);
      if (s.info) changed = true;
    }
    if (changed) this.emit('change', this.list());
  }

  /** A pause is over; its first answer will tell whether the cache survived it. */
  turnStarts(s) {
    clearTimeout(s.timer);
    if (!s.info || !s.used || s.estimated || s.ended) return;
    const ms = this.now() - s.used;
    if (ms >= MIN_PAUSE) s.pause = { ms, tokens: s.info.tokens, model: s.info.model, from: s.size };
  }

  turnEnds(s) {
    s.ended = { used: s.used, estimated: s.estimated, answer: s.info?.answer ?? null, tries: 0 };
    s.used = this.now();
    s.estimated = false;
  }

  later(id, s, ms) {
    clearTimeout(s.timer);
    s.failedAt = 0;
    s.timer = setTimeout(() => {
      this.check(id, s).catch((err) => {
        log.debug(`${id}: ${err.message}`);
        s.failedAt = this.now();
      });
    }, ms);
    s.timer.unref?.();
  }

  async check(id, s) {
    let info = null;
    let r = null;
    for (const bytes of WINDOWS) {
      r = await s.ref.read({ id: s.ref.id, file: s.file, from: -bytes });
      if (!r) break;
      info = lastAnswer(r.data);
      if (info || r.from === 0) break;
    }
    if (this.sessions.get(id) !== s) return;
    if (!r) {
      s.failedAt = this.now(); // no transcript yet, or not reachable
      return;
    }
    if (info?.compacted) info = null;
    s.file = r.file;
    const before = JSON.stringify(this.get(id));

    if (s.ended) {
      if (info && info.answer === s.ended.answer) {
        // No new answer: written late, or the turn never got one (stopped, a
        // local command) and the cache was not used.
        if (s.ended.tries++ < 1) return this.later(id, s, this.settleMs * 3);
        s.used = s.ended.used;
        s.estimated = s.ended.estimated;
      } else if (s.pause) await this.measure(s);
      if (this.sessions.get(id) !== s) return;
      s.ended = null;
      s.pause = null;
    } else if (info && s.status === 'working') {
      if (!s.used) [s.used, s.estimated] = [this.now(), true]; // first seen in the middle of a turn
    } else if (info && info.answer !== s.info?.answer) {
      // A turn Vicar did not see: its last measurement still holds if it ends
      // with the same answer. Else the file's age is only a limit, since Claude
      // Code also writes notes there later: it can say cold, never warm.
      const kept = this.seen[s.ref.id];
      const same = kept && kept.answer === info.answer;
      s.used = same ? kept.used : this.now() - (r.age ?? 0);
      s.estimated = !same;
    }
    s.info = info;
    s.size = r.size;
    if (info && s.used && !s.estimated && s.status !== 'working') this.keep(s);
    if (JSON.stringify(this.get(id)) !== before) this.emit('change', this.list());
  }

  async measure(s) {
    const p = s.pause;
    const r = await s.ref.read({ id: s.ref.id, file: s.file, from: p.from, max: FIRST_ANSWER });
    const hit = r ? foundInCache(r.data, p) : null;
    if (hit === null) return;
    const list = (this.samples[s.machineId] ??= []);
    list.push({ ms: Math.round(p.ms), hit, at: this.now() });
    if (list.length > SAMPLES) list.shift();
    log.info(`after a pause of ${Math.round(p.ms / MINUTE)} min the cache was ${hit ? 'still warm' : 'cold'} (lifetime ${Math.round(lifetimeFrom(list) / MINUTE)} min)`);
  }

  keep(s) {
    delete this.seen[s.ref.id]; // to the end: the oldest go first
    this.seen[s.ref.id] = { used: s.used, answer: s.info.answer };
    const ids = Object.keys(this.seen);
    for (const id of ids.slice(0, Math.max(0, ids.length - SEEN))) delete this.seen[id];
    writeFileAtomic(this.file, JSON.stringify({ samples: this.samples, seen: this.seen }));
  }
}
