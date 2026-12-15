// Vicar's own memory: what the orchestrator knows about you, your projects and
// how to get things done, and how it gets better at that over time.
//
// Tiers
//   core       preferences + standing rules. Small, hard-capped, shown at the
//              start of every conversation (frozen there, so it caches).
//   atlas      projects: which folder on which machine, which agents you use
//              there. Learned deterministically from what happens in herdr.
//   playbooks  short procedures learned from experience. Only a one-line index
//              enters the context when relevant; full steps come via `recall`.
//   notes      anything else worth keeping; searchable, never preloaded.
//   journal    append-only record of every turn with outcome signals. Never
//              injected; input for reflection and for `recall`.
//
// Learning loop (see reflect.js): turns are scored for salience from hard
// signals (corrections, declined actions, errors that were recovered,
// repeated workflows). Only when enough salience piles up does a background
// reflection run on a small model, proposing at most two structured changes
// that must cite journal evidence and pass gate.js. Every memory item tracks
// how often it was shown and whether the turn after it went well; that
// evidence promotes tentative items, demotes unhelpful ones and archives
// stale ones. Every change is written to a ledger and can be undone.

import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DATA_DIR, ensureDir, readJson, writeFileAtomic } from '../config.js';
import { randomToken } from '../crypto.js';
import { checkWrite, similarity, tokens } from './gate.js';
import { logger } from '../log.js';

const log = logger('memory');
const DIR = path.join(DATA_DIR, 'memory');
const FILES = {
  items: path.join(DIR, 'items.json'),
  projects: path.join(DIR, 'projects.json'),
  journal: path.join(DIR, 'journal.jsonl'),
  ledger: path.join(DIR, 'ledger.jsonl'),
  state: path.join(DIR, 'state.json'),
};
const CORE_BUDGET = 1400; // characters of always-loaded preferences + rules
const DAY = 24 * 3600 * 1000;

const CORRECTION = /^(no\b|nope|not that|that'?s (wrong|not)|wrong|i meant|i said|actually,? |nein|falsch|nicht (das|so)|ich meinte|eigentlich)/i;
const EXPLICIT = /\b(remember|from now on|in (the )?future|always|never|don'?t ever|merk dir|ab jetzt|künftig|immer|niemals|nie wieder)\b/i;

export class Memory extends EventEmitter {
  constructor({ settings, fleet = null } = {}) {
    super();
    this.settings = settings;
    this.fleet = fleet;
    ensureDir(DIR);
    this.items = readJson(FILES.items, { items: [] }).items;
    this.projects = readJson(FILES.projects, { projects: [] }).projects;
    this.state = readJson(FILES.state, { reflectedUntil: 0, lastReflection: 0 });
    this.recentJournal = this.loadJournalTail(80);
    for (const r of this.recentJournal) if (r.ts <= this.state.reflectedUntil) r.reflected = true;
    this.pendingSalience = this.recentJournal.filter((r) => !r.reflected).reduce((s, r) => s + (r.salience ?? 0), 0);
    this.conversation = { shown: new Set(), coreRev: -1 };
    this.coreRev = 0;
    this.lastTurn = null; // { id, attributed: [itemIds] }
    this.maintain();
  }

  get config() {
    return this.settings?.get().memory ?? {};
  }

  // --- persistence ----------------------------------------------------------

  saveItems() {
    writeFileAtomic(FILES.items, JSON.stringify({ items: this.items }, null, 1));
    this.emit('change');
  }

  saveProjects() {
    writeFileAtomic(FILES.projects, JSON.stringify({ projects: this.projects }, null, 1));
  }

  loadJournalTail(n) {
    try {
      const lines = fs.readFileSync(FILES.journal, 'utf8').trim().split('\n');
      return lines.slice(-n).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  }

  appendJournal(rec) {
    fs.appendFileSync(FILES.journal, JSON.stringify(rec) + '\n', { mode: 0o600 });
    this.recentJournal.push(rec);
    if (this.recentJournal.length > 200) this.recentJournal.splice(0, this.recentJournal.length - 200);
    // Rotate at ~5 MB, keep one old file.
    try {
      if (fs.statSync(FILES.journal).size > 5e6) fs.renameSync(FILES.journal, FILES.journal + '.1');
    } catch {
      /* ignore */
    }
  }

  ledger(entry) {
    const rec = { id: 'l_' + randomToken(6), ts: Date.now(), ...entry };
    fs.appendFileSync(FILES.ledger, JSON.stringify(rec) + '\n', { mode: 0o600 });
    return rec;
  }

  readLedger(limit = 100) {
    try {
      return fs
        .readFileSync(FILES.ledger, 'utf8')
        .trim()
        .split('\n')
        .slice(-limit)
        .map((l) => JSON.parse(l))
        .reverse();
    } catch {
      return [];
    }
  }

  // --- items ----------------------------------------------------------------

  active(kind) {
    return this.items.filter((i) => (i.status === 'active' || i.status === 'candidate') && (!kind || i.kind === kind));
  }

  rank(item) {
    const evidence = (item.helped + 1) / (item.helped + item.hurt + 2);
    const age = (Date.now() - (item.lastUsed ?? item.createdAt)) / DAY;
    const recency = Math.pow(0.5, age / 30);
    return evidence * (0.5 + 0.5 * recency) * (item.pinned ? 2 : 1);
  }

  /**
   * Add a memory item after passing the gate. `actor` is user | live | reflection.
   * Returns { item } or { error }.
   */
  add({ kind, text, title, when, steps, actor = 'live', evidence = [], status }) {
    const reason = checkWrite({ kind, text, title, when, steps });
    if (reason) return { error: `Not saved: ${reason}.` };
    const probe = kind === 'playbook' ? `${title} ${when ?? ''}` : text;
    const dup = this.items.find(
      (i) => i.status !== 'archived' && i.kind === kind && similarity(probe, i.kind === 'playbook' ? `${i.title} ${i.when ?? ''}` : i.text) >= 0.6,
    );
    if (dup) {
      // Same idea already known: refresh it instead of adding a near-copy.
      return this.update(dup.id, kind === 'playbook' ? { steps, when } : { text }, { actor, reason: 'merged near-duplicate' });
    }
    const now = Date.now();
    const item = {
      id: 'm_' + randomToken(5),
      kind,
      text: text ?? null,
      title: title ?? null,
      when: when ?? null,
      steps: steps ?? null,
      status: status ?? (actor === 'reflection' ? 'candidate' : 'active'),
      pinned: false,
      source: actor,
      evidence,
      createdAt: now,
      updatedAt: now,
      lastUsed: now,
      shown: 0,
      helped: 0,
      hurt: 0,
    };
    this.items.push(item);
    this.ledger({ actor, op: 'add', itemId: item.id, before: null, after: item });
    if (kind === 'preference' || kind === 'rule') this.coreRev += 1;
    this.enforceCoreBudget();
    this.saveItems();
    this.emit('learned', { item, actor });
    return { item };
  }

  update(id, patch, { actor = 'user', reason = null } = {}) {
    const item = this.items.find((i) => i.id === id);
    if (!item) return { error: 'No such memory item.' };
    const next = { ...item, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
    if (patch.text !== undefined || patch.steps !== undefined || patch.title !== undefined || patch.when !== undefined) {
      const why = checkWrite(next);
      if (why) return { error: `Not saved: ${why}.` };
    }
    const before = structuredClone(item);
    Object.assign(item, next, { updatedAt: Date.now() });
    this.ledger({ actor, op: 'update', itemId: id, before, after: structuredClone(item), reason });
    if (item.kind === 'preference' || item.kind === 'rule') this.coreRev += 1;
    this.saveItems();
    if (actor !== 'user') this.emit('learned', { item, actor, updated: true });
    return { item };
  }

  archive(id, { actor = 'user', reason = null } = {}) {
    return this.update(id, { status: 'archived' }, { actor, reason });
  }

  remove(id) {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx < 0) return { error: 'No such memory item.' };
    const [before] = this.items.splice(idx, 1);
    this.ledger({ actor: 'user', op: 'delete', itemId: id, before, after: null });
    this.coreRev += 1;
    this.saveItems();
    return { ok: true };
  }

  /** Revert a ledger entry (or the latest non-user change when no id is given). */
  undo(ledgerId) {
    const entries = this.readLedger(500);
    const entry = ledgerId ? entries.find((e) => e.id === ledgerId) : entries.find((e) => e.actor !== 'user' && e.op !== 'undo');
    if (!entry) return { error: 'Nothing to undo.' };
    const idx = this.items.findIndex((i) => i.id === entry.itemId);
    if (entry.before === null) {
      if (idx >= 0) this.items.splice(idx, 1);
    } else if (idx >= 0) {
      this.items[idx] = structuredClone(entry.before);
    } else {
      this.items.push(structuredClone(entry.before));
    }
    this.ledger({ actor: 'user', op: 'undo', itemId: entry.itemId, before: entry.after, after: entry.before, reason: `undo ${entry.id}` });
    this.coreRev += 1;
    this.saveItems();
    return { ok: true, undone: entry };
  }

  /** Keep the always-loaded core small: demote the weakest unpinned items to notes. */
  enforceCoreBudget() {
    const core = this.active().filter((i) => i.kind === 'preference' || i.kind === 'rule');
    let size = core.reduce((s, i) => s + i.text.length + 3, 0);
    if (size <= CORE_BUDGET) return;
    const victims = core.filter((i) => !i.pinned).sort((a, b) => this.rank(a) - this.rank(b));
    for (const v of victims) {
      if (size <= CORE_BUDGET) break;
      const before = structuredClone(v);
      v.kind = 'note';
      size -= v.text.length + 3;
      this.ledger({ actor: 'vicar', op: 'update', itemId: v.id, before, after: structuredClone(v), reason: 'core over budget, demoted to note' });
    }
  }

  /** Daily upkeep: archive stale or unhelpful items, promote proven candidates. */
  maintain() {
    const now = Date.now();
    let changed = false;
    for (const i of this.items) {
      if (i.status === 'archived' || i.pinned) continue;
      const before = structuredClone(i);
      if (i.status === 'candidate' && i.helped >= 2 && i.hurt === 0) i.status = 'active';
      else if (i.hurt >= 2 && i.hurt > i.helped) i.status = 'archived';
      else if (now - (i.lastUsed ?? i.createdAt) > 60 * DAY) i.status = 'archived';
      else if (i.helped + i.hurt >= 4 && this.rank(i) < 0.25) i.status = 'archived';
      if (i.status !== before.status) {
        changed = true;
        this.ledger({ actor: 'vicar', op: 'update', itemId: i.id, before, after: structuredClone(i), reason: `maintenance: ${before.status} -> ${i.status}` });
      }
    }
    if (changed) this.saveItems();
    clearTimeout(this.maintainTimer);
    this.maintainTimer = setTimeout(() => this.maintain(), DAY);
    this.maintainTimer.unref?.();
  }

  // --- project atlas (deterministic learning) --------------------------------

  learnProject({ machineId, machine, cwd, agent }) {
    if (!cwd || cwd === '/' || /^\/(root|home\/[^/]+|Users\/[^/]+)\/?$/.test(cwd) || cwd === '~') return;
    const name = cwd.split('/').filter(Boolean).pop();
    const key = `${machineId}:${cwd}`;
    let p = this.projects.find((x) => x.key === key);
    if (!p) {
      p = { key, name, machineId, machine, cwd, agents: {}, uses: 0, seen: 0, aliases: [], createdAt: Date.now() };
      this.projects.push(p);
    }
    p.machine = machine;
    p.seen += 1;
    p.lastSeen = Date.now();
    if (agent) p.agents[agent] = (p.agents[agent] ?? 0) + 1;
    this.projectsDirty = true;
  }

  /** Called on fleet changes: every agent session teaches where projects live. */
  observeFleet(sessions) {
    const before = this.projects.length;
    for (const s of sessions) {
      const seenKey = `${s.id}|${s.cwd}`;
      this.seenSessions ??= new Set();
      if (this.seenSessions.has(seenKey)) continue;
      this.seenSessions.add(seenKey);
      this.learnProject({ machineId: s.machineId, machine: s.machine, cwd: s.cwd, agent: s.agent });
    }
    if (this.projectsDirty) {
      this.projectsDirty = false;
      if (this.projects.length > 300) this.projects = this.projects.sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0)).slice(0, 300);
      this.saveProjects();
      if (this.projects.length !== before) this.emit('change');
    }
  }

  projectLine(p) {
    const agents = Object.entries(p.agents)
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k)
      .slice(0, 3)
      .join('/');
    return `${p.name}: ${p.cwd} on ${p.machine}${agents ? ` (usually ${agents})` : ''}`;
  }

  // --- context injection ----------------------------------------------------

  /**
   * Memory to put in front of a user turn, or null. Each item enters a
   * conversation at most once; the core is frozen per conversation and only
   * changes are added later.
   */
  contextBlock(utterance, { fresh = false } = {}) {
    if (this.config.enabled === false) return null;
    if (fresh) this.conversation = { shown: new Set(), coreRev: -1 };
    const conv = this.conversation;
    const lines = [];
    const attributed = [];

    const core = this.active().filter((i) => i.kind === 'preference' || i.kind === 'rule');
    const coreNew = core.filter((i) => !conv.shown.has(i.id));
    if (coreNew.length) {
      lines.push(conv.coreRev < 0 ? 'What you know about the user (follow these):' : 'Newly learned (follow these):');
      for (const i of coreNew) {
        lines.push(`- ${i.text}${i.status === 'candidate' ? ' (tentative)' : ''}`);
        conv.shown.add(i.id);
        attributed.push(i.id);
      }
    }
    conv.coreRev = this.coreRev;

    // Projects: the most used few at conversation start, plus any the user names.
    const words = new Set(tokens(utterance));
    const mentioned = this.projects.filter(
      (p) => words.has(p.name.toLowerCase()) || p.aliases.some((a) => words.has(a.toLowerCase())),
    );
    const top = fresh ? [...this.projects].sort((a, b) => b.seen - a.seen).slice(0, 6) : [];
    const projects = [...new Map([...mentioned, ...top].map((p) => [p.key, p])).values()].filter((p) => !conv.shown.has(p.key));
    if (projects.length) {
      lines.push('Known projects:');
      for (const p of projects.slice(0, 8)) {
        lines.push(`- ${this.projectLine(p)}`);
        conv.shown.add(p.key);
      }
    }

    // Playbooks: index lines only, and only the relevant ones.
    const books = this.active('playbook')
      .map((b) => ({ b, score: similarity(utterance, `${b.title} ${b.when ?? ''}`) }))
      .filter((x) => x.score >= 0.12 && !conv.shown.has(x.b.id))
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    if (books.length) {
      lines.push('Playbooks that may apply (call recall with the id for the steps):');
      for (const { b } of books) {
        lines.push(`- ${b.id}: ${b.title}${b.when ? ` (when ${b.when})` : ''}`);
        conv.shown.add(b.id);
        attributed.push(b.id);
      }
    }

    for (const id of attributed) {
      const it = this.items.find((x) => x.id === id);
      if (it) {
        it.shown += 1;
        it.lastShown = Date.now();
      }
    }
    this.pendingAttribution = attributed;
    if (!lines.length) return null;
    return `<vicar-memory>\n${lines.join('\n')}\n</vicar-memory>`;
  }

  // --- tools ----------------------------------------------------------------

  recall(query) {
    const q = String(query ?? '').trim();
    const byId = this.items.find((i) => i.id === q);
    const hits = byId
      ? [byId]
      : this.items
          .filter((i) => i.status !== 'archived')
          .map((i) => ({ i, s: similarity(q, [i.text, i.title, i.when, i.steps].filter(Boolean).join(' ')) }))
          .filter((x) => x.s > 0.05)
          .sort((a, b) => b.s - a.s)
          .slice(0, 5)
          .map((x) => x.i);
    const out = [];
    for (const i of hits) {
      i.lastUsed = Date.now();
      (this.pendingAttribution ??= []).push(i.id);
      if (i.kind === 'playbook') out.push(`[${i.id}] playbook "${i.title}"${i.when ? ` (when ${i.when})` : ''}:\n${i.steps}`);
      else out.push(`[${i.id}] ${i.kind}: ${i.text}`);
    }
    const projects = this.projects
      .map((p) => ({ p, s: similarity(q, `${p.name} ${p.cwd} ${p.machine} ${p.aliases.join(' ')}`) }))
      .filter((x) => x.s > 0.1)
      .sort((a, b) => b.s - a.s)
      .slice(0, 4);
    for (const { p } of projects) out.push(`project ${this.projectLine(p)}`);
    const past = this.recentJournal
      .filter((r) => r.kind === 'user' && similarity(q, r.text) > 0.2)
      .slice(-3)
      .map((r) => `earlier (${new Date(r.ts).toISOString().slice(0, 10)}): user said "${r.text.slice(0, 140)}"`);
    out.push(...past);
    if (hits.length) this.saveItems();
    return out.length ? out.join('\n') : 'Nothing relevant in memory.';
  }

  forget(query) {
    const q = String(query ?? '').trim();
    const target =
      this.items.find((i) => i.id === q) ??
      this.items
        .filter((i) => i.status !== 'archived')
        .map((i) => ({ i, s: similarity(q, [i.text, i.title].filter(Boolean).join(' ')) }))
        .sort((a, b) => b.s - a.s)
        .find((x) => x.s >= 0.3)?.i;
    if (!target) return { error: 'No matching memory found.' };
    this.archive(target.id, { actor: 'live', reason: 'user asked to forget' });
    return { item: target };
  }

  // --- learning signals -------------------------------------------------------

  /** Record a finished turn, score its salience and credit/blame shown memories. */
  observeTurn({ kind, text, reply, tools = [], error }) {
    const signals = [];
    if (kind === 'user') {
      if (CORRECTION.test(text)) signals.push('correction');
      if (EXPLICIT.test(text)) signals.push('explicit');
      // Credit assignment for the previous turn's memories.
      if (this.lastTurn?.attributed.length) {
        const good = !signals.includes('correction');
        for (const id of this.lastTurn.attributed) {
          const it = this.items.find((x) => x.id === id);
          if (it) {
            if (good) it.helped += 1;
            else it.hurt += 1;
            it.lastUsed = Date.now();
          }
        }
        this.saveItems();
      }
      if (signals.includes('correction')) {
        const prev = [...this.recentJournal].reverse().find((r) => r.kind === 'user');
        if (prev) prev.correctedBy = true;
      }
    }
    const errors = tools.filter((t) => !t.ok);
    if (errors.some((t) => /declined/i.test(t.result ?? ''))) signals.push('declined');
    else if (errors.length) signals.push('tool_error');
    if (errors.length && tools.some((t, idx) => t.ok && tools.slice(0, idx).some((e) => !e.ok && e.name === t.name))) signals.push('recovered');
    if (tools.filter((t) => t.ok).length >= 3) signals.push('workflow');
    if (error) signals.push('failed');
    if (kind === 'user' && tools.length) {
      const similarBefore = this.recentJournal.filter((r) => r.kind === 'user' && r.tools?.length && similarity(r.text, text) >= 0.5);
      if (similarBefore.length >= 1) signals.push('repeated');
    }

    const weights = { correction: 3, explicit: 1, declined: 2, tool_error: 1, recovered: 2, workflow: 1, failed: 1, repeated: 2 };
    const salience = signals.reduce((s, k) => s + (weights[k] ?? 0), 0);
    const rec = {
      id: 'j_' + randomToken(5),
      ts: Date.now(),
      kind,
      text: String(text).slice(0, 300),
      reply: String(reply ?? '').slice(0, 240),
      tools: tools.map((t) => ({ name: t.name, ok: t.ok, args: summarizeArgs(t.input), result: t.ok ? undefined : String(t.result ?? '').slice(0, 160) })),
      error: error ? String(error).slice(0, 160) : undefined,
      signals,
      salience,
    };
    this.appendJournal(rec);
    this.pendingSalience += salience;
    this.lastTurn = { id: rec.id, attributed: this.pendingAttribution ?? [] };
    this.pendingAttribution = [];

    // Deterministic project learning from tool calls.
    for (const t of tools) {
      if (t.ok && t.name === 'start_agent' && t.input?.cwd) {
        const m = this.fleet?.findMachine?.(t.input.machine) ?? this.fleet?.list?.().find((x) => x.status === 'online');
        if (m) this.learnProject({ machineId: m.id, machine: m.label, cwd: t.input.cwd, agent: t.input.kind });
      }
    }
    if (this.projectsDirty) {
      this.projectsDirty = false;
      this.saveProjects();
    }
    this.emit('turn', rec);
  }

  /** Journal records that haven't been reflected on yet and carry signal. */
  unreflected() {
    return this.recentJournal.filter((r) => !r.reflected && (r.salience > 0 || r.correctedBy));
  }

  markReflected(ids) {
    const set = new Set(ids);
    for (const r of this.recentJournal) {
      if (set.has(r.id)) {
        r.reflected = true;
        this.state.reflectedUntil = Math.max(this.state.reflectedUntil, r.ts);
      }
    }
    this.state.lastReflection = Date.now();
    writeFileAtomic(FILES.state, JSON.stringify(this.state));
    this.pendingSalience = this.unreflected().reduce((s, r) => s + (r.salience ?? 0), 0);
  }

  publicState() {
    return {
      items: this.items.map((i) => ({ ...i, rank: Number(this.rank(i).toFixed(2)) })),
      projects: [...this.projects].sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0)).slice(0, 100),
      pendingSalience: this.pendingSalience,
      ledger: this.readLedger(40),
    };
  }
}

function summarizeArgs(input) {
  if (!input || typeof input !== 'object') return undefined;
  const s = JSON.stringify(input);
  return s.length > 160 ? s.slice(0, 160) + '…' : s;
}

export function memoryLog() {
  return log;
}
