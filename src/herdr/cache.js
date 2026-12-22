// Is a Claude session's prompt cache still warm? Claude Code notes with every
// answer what it read from and wrote to the cache and for how long that lives
// (one hour or five minutes, renewed by every request). So the last answer in
// the session's transcript tells when the cache runs out. Read when a session
// appears and when its agent's status changes; no request, no tokens.

import { EventEmitter } from 'node:events';
import { transcriptRef } from './transcript.js';
import { logger } from '../log.js';

const log = logger('cache');
const WINDOWS = [256 << 10, 4 << 20]; // bytes from the end of the transcript
const SETTLE_MS = 1200; // the last lines are written a moment after the status changes
const RETRY_MS = 30000;
const HOUR = 3600e3;
const FIVE_MINUTES = 300e3;

/** { at, ttl, tokens } of the last answer in a piece of transcript, or null; `compacted` when the conversation was cut since. */
export function cacheFrom(data) {
  const lines = String(data).split('\n');
  let last = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"') && !lines[i].includes('compact_boundary')) continue;
    let e;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      continue; // cut off at the start of the window, or still being written
    }
    if (e.isSidechain) continue;
    if (e.type === 'system' && e.subtype === 'compact_boundary') {
      if (!last) return { compacted: true };
      break;
    }
    const u = e.type === 'assistant' ? e.message?.usage : null;
    if (!u) continue;
    const written = u.cache_creation_input_tokens ?? 0;
    const read = u.cache_read_input_tokens ?? 0;
    const at = Date.parse(e.timestamp);
    if (!(written + read) || !Number.isFinite(at)) continue;
    last ??= { at, ttl: 0, tokens: written + read + (u.input_tokens ?? 0) };
    // An answer that only read the cache does not say how long it lives; an earlier one does.
    const c = u.cache_creation ?? {};
    if (c.ephemeral_1h_input_tokens || e.promptCacheRequested === '1h') last.ttl = HOUR;
    else if (written) last.ttl = FIVE_MINUTES;
    if (last.ttl) return last;
  }
  return last && { ...last, ttl: FIVE_MINUTES };
}

export class CacheWatch extends EventEmitter {
  constructor({ fleet, settleMs = SETTLE_MS }) {
    super();
    this.fleet = fleet;
    this.settleMs = settleMs;
    this.sessions = new Map(); // session id -> { ref, status, info, failedAt, timer }
    fleet.on('change', () => this.sync());
  }

  /** { at, ttl, tokens, expiresAt } or null when Vicar does not know. */
  get(sessionId) {
    const info = this.sessions.get(sessionId)?.info;
    return info ? { ...info, expiresAt: info.at + info.ttl } : null;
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
      for (const agent of machine.snapshot?.agents ?? []) {
        const ref = transcriptRef(machine, agent);
        if (!ref) continue;
        const id = `${machine.id}/${agent.pane_id}`;
        seen.add(id);
        const old = this.sessions.get(id);
        const status = agent.agent_status;
        if (old?.ref.id === ref.id) {
          const moved = old.status !== status;
          // Its turn just ended: warm as of now, until the transcript says exactly.
          if (moved && old.status === 'working' && old.info) {
            old.info = { ...old.info, at: Date.now() };
            changed = true;
          }
          old.status = status;
          old.ref = ref;
          if (moved || (old.failedAt && Date.now() - old.failedAt > RETRY_MS)) this.later(id, old, this.settleMs);
          continue;
        }
        // New here, or a fresh conversation in the same pane (/clear).
        if (old) clearTimeout(old.timer);
        if (old?.info) changed = true;
        const s = { ref, status, info: null, failedAt: 0, timer: null };
        this.sessions.set(id, s);
        this.later(id, s, 0);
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

  later(id, s, ms) {
    clearTimeout(s.timer);
    s.failedAt = 0;
    s.timer = setTimeout(() => this.check(id, s), ms);
    s.timer.unref?.();
  }

  async check(id, s) {
    let info = null;
    try {
      for (const bytes of WINDOWS) {
        const r = await s.ref.read({ id: s.ref.id, file: null, from: -bytes });
        if (!r) {
          s.failedAt = Date.now(); // no transcript yet, or not reachable
          break;
        }
        info = cacheFrom(r.data);
        if (info || r.from === 0) break;
      }
    } catch (err) {
      log.debug(`${id}: ${err.message}`);
      s.failedAt = Date.now();
    }
    if (this.sessions.get(id) !== s || (s.failedAt && s.info)) return;
    if (info?.compacted) info = null;
    if (JSON.stringify(info) === JSON.stringify(s.info)) return;
    s.info = info;
    this.emit('change', this.list());
  }
}
