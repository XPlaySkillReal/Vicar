// Vicar's own memory: what the orchestrator knows about you, your projects and
// how to get things done, and how it gets better at that over time.
//
// Tiers
//   core       preferences, standing rules and facts (what your words mean,
//              how your setup is). Small, capped, at the start of every
//              conversation; changes follow as they happen. Only titles, the
//              text comes via `recall`; what guards something is said in full.
//   atlas      projects: which folder on which machine, which agents you use
//              there. Learned deterministically from the threads.
//   playbooks  short procedures learned from experience. One index line each
//              at the start of a conversation; the steps come via `recall`.
//   notes      anything else worth keeping; the title when your words touch them.
//   journal    append-only record of every turn. Never injected; read by the
//              review and searched by `recall`.
//
// Learning (see reflect.js): a model of its own, outside the conversation,
// reads every turn afterwards. It proposes a few changes, each resting on your
// words, and says which memories helped or got in the way. gate.js checks
// them; every change is written to a ledger and can be undone.

import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DATA_DIR, ensureDir, holdsList, readKept, writeFileAtomic } from '../config.js';
import { randomToken } from '../crypto.js';
import { checkWrite, matches, opposed, safeguard, similarity, tokens } from './gate.js';
import { tr } from '../../web/js/i18n.js';

const DIR = path.join(DATA_DIR, 'memory');
const FILES = {
  items: path.join(DIR, 'items.json'),
  projects: path.join(DIR, 'projects.json'),
  journal: path.join(DIR, 'journal.jsonl'),
  ledger: path.join(DIR, 'ledger.jsonl'),
  state: path.join(DIR, 'state.json'),
};
export const CORE_BUDGET = 2400; // characters of always-loaded preferences, rules and facts
const CORE_KINDS = new Set(['preference', 'rule', 'fact']);
const REMIND_TURNS = 30; // a long conversation gets compacted: say the core again
const MAX_BOOKS = 12; // playbooks in the index
const SHORT = 60; // characters: a text up to this long is its own title
const MAX_OPEN = 12; // entries one recall opens by id
const DAY = 24 * 3600 * 1000;
const ACTIVITY_DAYS = 36;

export const isCore = (i) => CORE_KINDS.has(i.kind);

export class Memory extends EventEmitter {
  constructor({ settings, fleet = null } = {}) {
    super();
    this.settings = settings;
    this.fleet = fleet;
    this.projectOf = (_machineId, cwd) => cwd; // the project a folder belongs to (fleet/projects.js); null: not known yet
    ensureDir(DIR);
    for (const f of [FILES.journal, FILES.ledger]) endLine(f);
    this.items = readKept(FILES.items, { items: [] }, holdsList('items')).items;
    this.projects = readKept(FILES.projects, { projects: [] }, holdsList('projects')).projects;
    this.state = readKept(FILES.state, {}, (v) => v && typeof v === 'object');
    this.state.reviewedUntil ??= 0;
    this.recentJournal = this.loadJournalTail(200);
    this.conversation = newConversation();
    this.inPlay = new Set(); // memories looked up in this turn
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
    return readJsonlTail(FILES.journal, n);
  }

  appendJournal(rec) {
    fs.appendFileSync(FILES.journal, JSON.stringify(rec) + '\n', { mode: 0o600 });
    this.recentJournal.push(rec);
    if (this.recentJournal.length > 400) this.recentJournal.splice(0, this.recentJournal.length - 400);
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
    return readJsonlTail(FILES.ledger, limit).reverse();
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
   * `full`: true, it guards something: always say it in full; false, judged that
   * the title is enough; left out, nobody has judged it, so it is said in full.
   * Returns { item } or { error }.
   */
  add({ kind, text, title, when, steps, full, actor = 'live', evidence = [], status, replaces = null }) {
    title = titleFor({ kind, text, title }, actor);
    const reason = checkWrite({ kind, text, title, when, steps });
    if (reason) return { error: tr('Not saved: {reason}.', { reason: tr(reason) }) };
    const probe = kind === 'playbook' ? `${title} ${when ?? ''}` : text;
    const other = (i) => kind !== 'playbook' && opposed(text, i.text);
    const alike = this.items.filter((i) => i.status !== 'archived' && i.kind === kind && similarity(probe, i.kind === 'playbook' ? `${i.title} ${i.when ?? ''}` : i.text) >= 0.6);
    let dup = alike.find((i) => !other(i)) ?? alike[0];
    if (dup && other(dup) && actor === 'user') dup = undefined; // you know what you write
    // The contrary of something known, or other words for something you pinned: you decide.
    if (dup && actor !== 'user' && dup.status !== 'proposed' && (other(dup) || (dup.pinned && actor === 'live' && dup.text !== (text ?? null)))) status = 'proposed';
    if (dup && status === 'proposed') {
      if (this.items.some((i) => i.status === 'proposed' && i.replaces === dup.id && i.text === (text ?? null) && i.steps === (steps ?? null))) return { error: tr('Already proposed.') };
      if (dup.status === 'proposed') return { error: tr('Already proposed.') };
      replaces ??= dup.id;
    } else if (dup) {
      if (dup.pinned && actor === 'reflection') return { error: tr('Already known.') };
      // Same idea already known: refresh it instead of adding a near-copy.
      // Said again by you, a proposal counts, unless it would replace something you pinned.
      const counts = dup.status === 'proposed' && actor !== 'reflection' && !this.items.some((i) => i.id === dup.replaces && i.pinned);
      return this.update(dup.id, { ...(kind === 'playbook' ? { steps, when } : { text, title: title ?? undefined, full }), ...(counts ? { status: 'active' } : {}) }, { actor, reason: 'merged near-duplicate' });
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
      ...(this.items.find((i) => i.id === replaces)?.full === true ? { full: true } : typeof full === 'boolean' ? { full } : {}),
      source: actor,
      evidence,
      ...(replaces ? { replaces } : {}),
      createdAt: now,
      updatedAt: now,
      lastUsed: now,
      shown: 0,
      helped: 0,
      hurt: 0,
    };
    this.items.push(item);
    this.ledger({ actor, op: 'add', itemId: item.id, before: null, after: item });
    this.enforceCoreBudget();
    this.saveItems();
    this.emit('learned', { item, actor });
    return { item };
  }

  update(id, patch, { actor = 'user', reason = null } = {}) {
    const item = this.items.find((i) => i.id === id);
    if (!item) return { error: tr('No such memory item.') };
    const next = { ...item, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
    if (next.kind !== 'playbook') {
      // A title stands for its text: new words without a new title have none.
      if (patch.title === undefined && next.text !== item.text) next.title = null;
      else if (patch.title !== undefined) next.title = titleFor(next, actor);
      // So does the word that the title is enough. A mark goes only when you take it away.
      if (typeof patch.full !== 'boolean') next.full = item.full === false && next.text !== item.text ? undefined : item.full;
      if (item.full === true && actor !== 'user') next.full = true;
    }
    if (patch.text !== undefined || patch.steps !== undefined || patch.title !== undefined || patch.when !== undefined) {
      const why = checkWrite(next);
      if (why) return { error: tr('Not saved: {reason}.', { reason: tr(why) }) };
    }
    const before = structuredClone(item);
    Object.assign(item, next, { updatedAt: Date.now() });
    // An approved proposal takes the place of what it improves on.
    if (item.replaces && before.status === 'proposed' && item.status === 'active') {
      const old = item.replaces;
      delete item.replaces;
      if (this.items.some((i) => i.id === old)) this.archive(old, { actor, reason: `replaced by ${id}` });
    }
    this.ledger({ actor, op: 'update', itemId: id, before, after: structuredClone(item), reason });
    if (isCore(item)) this.enforceCoreBudget();
    this.saveItems();
    if (actor !== 'user') this.emit('learned', { item, actor, updated: true });
    return { item };
  }

  /** What the review says about an entry nobody has judged: its title, if it has none, and whether that is enough. */
  entitle(id, title, full) {
    const item = this.items.find((i) => i.id === id);
    if (!item || !unjudged(item) || typeof full !== 'boolean') return false;
    const named = item.title ?? titleFor({ ...item, title }, 'reflection');
    if (!named || checkWrite({ ...item, title: named })) return false;
    const before = structuredClone(item);
    Object.assign(item, { title: named, full });
    this.ledger({ actor: 'reflection', op: 'update', itemId: id, before, after: structuredClone(item), reason: full ? 'title added, always in full' : 'title added' });
    this.saveItems();
    return true;
  }

  archive(id, { actor = 'user', reason = null } = {}) {
    return this.update(id, { status: 'archived' }, { actor, reason });
  }

  remove(id) {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx < 0) return { error: tr('No such memory item.') };
    const [before] = this.items.splice(idx, 1);
    this.ledger({ actor: 'user', op: 'delete', itemId: id, before, after: null });
    this.saveItems();
    return { ok: true };
  }

  /** Revert a ledger entry (or the latest non-user change when no id is given). */
  undo(ledgerId) {
    const entries = this.readLedger(500);
    const entry = ledgerId ? entries.find((e) => e.id === ledgerId) : entries.find((e) => e.actor !== 'user' && e.op !== 'undo');
    if (!entry) return { error: tr('Nothing to undo.') };
    const idx = this.items.findIndex((i) => i.id === entry.itemId);
    if (entry.before === null) {
      if (idx >= 0) this.items.splice(idx, 1);
    } else if (idx >= 0) {
      this.items[idx] = structuredClone(entry.before);
    } else {
      this.items.push(structuredClone(entry.before));
    }
    this.ledger({ actor: 'user', op: 'undo', itemId: entry.itemId, before: entry.after, after: entry.before, reason: `undo ${entry.id}` });
    this.saveItems();
    return { ok: true, undone: entry };
  }

  coreSize() {
    return this.active().filter(isCore).reduce((s, i) => s + i.text.length + 3, 0);
  }

  /** Keep the always-loaded core small: demote the weakest unpinned items to notes, but none that guards something or may. */
  enforceCoreBudget() {
    const core = this.active().filter(isCore);
    let size = this.coreSize();
    if (size <= CORE_BUDGET) return;
    const victims = core.filter((i) => !i.pinned && !mayGuard(i)).sort((a, b) => this.rank(a) - this.rank(b));
    for (const v of victims) {
      if (size <= CORE_BUDGET) break;
      const before = structuredClone(v);
      v.kind = 'note';
      v.lastUsed = Date.now(); // it was in use until now: notes fade from here
      size -= v.text.length + 3;
      this.ledger({ actor: 'vicar', op: 'update', itemId: v.id, before, after: structuredClone(v), reason: 'core over budget, demoted to note' });
    }
  }

  /** Upkeep, daily and after each review: archive stale or unhelpful items, promote proven candidates. */
  maintain() {
    const now = Date.now();
    let changed = false;
    for (const i of this.items) {
      if (i.status === 'archived' || i.pinned) continue;
      const before = structuredClone(i);
      const age = now - i.createdAt;
      if (i.hurt >= 2 && i.hurt > i.helped) i.status = 'archived';
      else if (i.status === 'candidate' && !i.hurt && (i.helped >= 1 || (isCore(i) && age > 14 * DAY && i.shown >= 5))) i.status = 'active';
      // What you like stays true unused; a procedure or note nobody needs fades.
      else if (!isCore(i) && i.status !== 'proposed' && now - (i.lastUsed ?? i.createdAt) > 60 * DAY) i.status = 'archived';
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
      p = { key, name, machineId, machine, cwd, agents: {}, seen: 0, createdAt: Date.now() };
      this.projects.push(p);
    }
    p.machine = machine;
    p.seen += 1;
    p.lastSeen = Date.now();
    if (agent) p.agents[agent] = (p.agents[agent] ?? 0) + 1;
    this.projectsDirty = true;
  }

  /** Folders learned as projects that belong to another one (a worktree, a folder inside) become part of it. */
  joinProjects() {
    const before = this.projects;
    const joined = new Map();
    for (const old of before) {
      const cwd = this.projectOf(old.machineId, old.cwd) ?? old.cwd;
      const p = cwd === old.cwd ? old : { ...old, cwd, key: `${old.machineId}:${cwd}`, name: cwd.split('/').filter(Boolean).pop() ?? old.name };
      const same = joined.get(p.key);
      if (!same) {
        joined.set(p.key, p === old ? old : { ...p, agents: { ...p.agents } });
        continue;
      }
      const agents = { ...same.agents };
      for (const [k, n] of Object.entries(p.agents ?? {})) agents[k] = (agents[k] ?? 0) + n;
      joined.set(p.key, { ...same, agents, seen: same.seen + p.seen, createdAt: Math.min(same.createdAt ?? Infinity, p.createdAt ?? Infinity), lastSeen: Math.max(same.lastSeen ?? 0, p.lastSeen ?? 0) });
    }
    const now = [...joined.values()];
    if (now.length === before.length && now.every((p, i) => p === before[i])) return;
    this.projects = now;
    this.saveProjects();
    this.emit('change');
  }

  /** Called on fleet changes: every agent session teaches where projects live. */
  observeFleet(sessions) {
    const before = this.projects.length;
    for (const s of sessions) {
      const seenKey = `${s.id}|${s.cwd}`;
      this.seenSessions ??= new Set();
      if (this.seenSessions.has(seenKey)) continue;
      const cwd = s.cwd && this.projectOf(s.machineId, s.cwd);
      if (s.cwd && !cwd) continue; // next time
      this.seenSessions.add(seenKey);
      this.learnProject({ machineId: s.machineId, machine: s.machine, cwd, agent: s.agent });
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
   * Memory to put in front of a turn, or null. An item is said once per
   * conversation, again when it changed, and taken back when it is gone. The
   * core is repeated in long conversations, whose start the agent may have
   * compacted away. Entries come as titles with their id, for `recall`; short
   * ones and those that guard something, or may, in full (saidInFull).
   */
  contextBlock(utterance, { fresh = false } = {}) {
    if (this.config.enabled === false) return null;
    if (fresh) this.conversation = newConversation();
    const conv = this.conversation;
    const again = conv.turns > 0 && conv.turns % REMIND_TURNS === 0;
    const first = conv.turns === 0;
    conv.turns += 1;
    const lines = [];
    const live = this.active();
    const say = (i, line) => {
      lines.push(line);
      conv.shown.set(i.id, { saying: sayingOf(i), text: i.text, title: titleOf(i), full: saidInFull(i) });
      i.shown += 1;
    };
    // Also when only the text behind a title changed: it may have been opened before.
    // Said in full before, a title adds nothing.
    const news = (i) => {
      const old = conv.shown.get(i.id);
      return !old || old.text !== i.text || (!old.full && (saidInFull(i) || old.title !== titleOf(i))) || (i.kind === 'playbook' && old.saying !== sayingOf(i));
    };

    const gone = [...conv.shown].filter(([id]) => !live.some((i) => i.id === id));
    if (gone.length) {
      lines.push('No longer applies:');
      for (const [id, { saying }] of gone) {
        lines.push(`- ${saying}`);
        conv.shown.delete(id);
      }
    }

    const core = live.filter((i) => isCore(i) && (again || news(i)));
    if (core.length) {
      const how = core.every(saidInFull) ? 'follow these' : `follow these; ${ONLY_TITLES}`;
      lines.push(first || again ? `What you know about the user (${how}):` : `New or changed (${how}):`);
      for (const i of core) say(i, `- ${sayingOf(i)}${i.status === 'candidate' ? ' (tentative)' : ''}`);
    }

    // Projects: the most used few at conversation start, plus any the user names.
    const words = new Set(tokens(utterance));
    const mentioned = this.projects.filter((p) => words.has(p.name.toLowerCase()));
    const top = fresh ? [...this.projects].sort((a, b) => b.seen - a.seen).slice(0, 6) : [];
    const projects = [...new Map([...mentioned, ...top].map((p) => [p.key, p])).values()].filter((p) => !conv.projects.has(p.key));
    if (projects.length) {
      lines.push('Known projects:');
      for (const p of projects.slice(0, 8)) {
        lines.push(`- ${this.projectLine(p)}`);
        conv.projects.add(p.key);
      }
    }

    // Playbooks: one line each, whatever the words; the agent sees which fits.
    const books = live
      .filter((i) => i.kind === 'playbook')
      .sort((a, b) => this.rank(b) - this.rank(a))
      .slice(0, MAX_BOOKS)
      .filter((i) => again || news(i));
    if (books.length) {
      lines.push('Playbooks (when one fits, recall it by id for the steps first):');
      for (const b of books) say(b, `- ${b.id}: ${sayingOf(b)}`);
    }

    const notes = live
      .filter((i) => i.kind === 'note' && news(i))
      .map((i) => ({ i, n: matches(utterance, `${i.title ?? ''} ${i.text}`) }))
      .filter((x) => x.n >= 2)
      .sort((a, b) => b.n - a.n)
      .slice(0, 3);
    if (notes.length) {
      lines.push(notes.every(({ i }) => saidInFull(i)) ? 'Notes that may matter here:' : `Notes that may matter here (${ONLY_TITLES}):`);
      for (const { i } of notes) {
        i.lastUsed = Date.now();
        say(i, `- ${sayingOf(i)}`);
      }
    }

    if (!lines.length) return null;
    return `<vicar-memory>\n${lines.join('\n')}\n</vicar-memory>`;
  }

  // --- tools ----------------------------------------------------------------

  recall(query) {
    const q = String(query ?? '').trim();
    const ids = new Set(q.split(/[\s,;]+/));
    const byId = this.items.filter((i) => ids.has(i.id)).slice(0, MAX_OPEN);
    const hits = byId.length
      ? byId
      : this.active()
          .map((i) => ({ i, n: matches(q, [i.text, i.title, i.when, i.steps].filter(Boolean).join(' ')) }))
          .filter((x) => x.n > 0)
          .sort((a, b) => b.n - a.n)
          .slice(0, 5)
          .map((x) => x.i);
    const out = [];
    for (const i of hits) {
      i.lastUsed = Date.now();
      this.inPlay.add(i.id);
      const but = i.status === 'archived' ? ' (no longer applies)' : i.status === 'proposed' ? ' (only proposed, the user has not approved it)' : '';
      if (i.kind === 'playbook') out.push(`[${i.id}] playbook "${i.title}"${i.when ? ` (when ${i.when})` : ''}${but}:\n${i.steps}`);
      else out.push(`[${i.id}] ${i.kind}${but}: ${i.text}`);
    }
    const projects = this.projects
      .map((p) => ({ p, s: similarity(q, `${p.name} ${p.cwd} ${p.machine}`) }))
      .filter((x) => x.s > 0.1)
      .sort((a, b) => b.s - a.s)
      .slice(0, 4);
    for (const { p } of projects) out.push(`project ${this.projectLine(p)}`);
    if (!byId.length) out.push(...this.searchJournal(q));
    if (hits.length) this.saveItems();
    return out.length ? out.join('\n') : 'Nothing relevant in memory.';
  }

  /** Earlier turns, however long ago, that share the rarest words with the query. */
  searchJournal(query, limit = 4) {
    const want = [...new Set(tokens(query))];
    if (!want.length) return [];
    const all = [...readJsonlTail(FILES.journal + '.1', 20000), ...readJsonlTail(FILES.journal, 20000)];
    const found = all.map((r) => ({ r, hit: want.filter((w) => matches(w, `${r.text} ${r.reply}`)) })).filter((x) => x.hit.length);
    const weight = Object.fromEntries(want.map((w) => [w, Math.log(1 + all.length / (1 + found.filter((x) => x.hit.includes(w)).length))]));
    return found
      .map((x) => ({ r: x.r, score: x.hit.reduce((s, w) => s + weight[w], 0) }))
      .sort((a, b) => b.score - a.score || b.r.ts - a.r.ts)
      .slice(0, limit)
      .map(({ r }) => `earlier (${new Date(r.ts).toISOString().slice(0, 10)}): ${r.kind === 'user' ? 'user said' : 'event'} "${r.text.slice(0, 200)}", you answered "${(r.reply ?? '').slice(0, 200)}"`);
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

  /** Record a finished turn, for the review and for `recall`. */
  observeTurn({ kind, text, reply, tools = [], error }) {
    const signals = [];
    const failed = tools.filter((t) => !t.ok);
    if (failed.some((t) => /declined/i.test(t.result ?? ''))) signals.push('declined');
    else if (failed.length) signals.push('tool_error');
    if (failed.length && tools.some((t, idx) => t.ok && tools.slice(0, idx).some((e) => !e.ok && e.name === t.name))) signals.push('recovered');
    if (error) signals.push('failed');
    const rec = {
      id: 'j_' + randomToken(5),
      ts: Math.max(Date.now(), (this.recentJournal.at(-1)?.ts ?? 0) + 1), // the review goes by it
      kind,
      text: String(text).slice(0, 1000),
      reply: String(reply ?? '').slice(0, 600),
      tools: tools.map((t) => ({ name: t.name, ok: t.ok, args: summarizeArgs(t.input), result: t.ok ? undefined : String(t.result ?? '').slice(0, 160) })),
      error: error ? String(error).slice(0, 160) : undefined,
      signals,
      ...(this.inPlay.size ? { recalled: [...this.inPlay] } : {}),
    };
    this.inPlay.clear();
    this.appendJournal(rec);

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

  /** Turns the review has not read yet, oldest first. */
  unreviewed() {
    return this.recentJournal.filter((r) => r.ts > this.state.reviewedUntil);
  }

  /** The review read everything up to `ts`. */
  markReviewed(ts) {
    this.saveState({ reviewedUntil: Math.max(this.state.reviewedUntil, ts) });
  }

  saveState(patch) {
    Object.assign(this.state, patch);
    writeFileAtomic(FILES.state, JSON.stringify(this.state));
    this.emit('change');
  }

  /** What the review thinks an item did in a conversation. */
  credit(id, effect) {
    const item = this.items.find((i) => i.id === id && i.status !== 'archived');
    if (!item) return;
    item[effect === 'hurt' ? 'hurt' : 'helped'] += 1;
    if (effect !== 'hurt') item.lastUsed = Date.now();
    this.saveItems();
  }

  /** What you deleted, turned down or took back: not to be learned again. */
  turnedDown() {
    const kept = new Set(this.active().map((i) => i.id));
    return this.readLedger(500)
      .filter((e) => (e.op === 'delete' || (e.op === 'undo' && !e.after) || (e.op === 'update' && e.after?.status === 'archived' && e.actor !== 'vicar' && e.actor !== 'reflection')) && !kept.has(e.itemId) && !/^replaced by/.test(e.reason ?? ''))
      .map((e) => e.before?.text ?? e.before?.title)
      .filter(Boolean)
      .slice(0, 20);
  }

  /** The conversation is over: a good moment to look back at it. */
  conversationEnded() {
    this.emit('ended');
  }

  publicState() {
    return {
      items: this.items.map((i) => ({ ...i, rank: Number(this.rank(i).toFixed(2)), ...(i.kind === 'playbook' ? {} : { inFull: saidInFull(i), guards: safeguard(i.text), shownAs: titleOf(i) }) })),
      projects: [...this.projects].sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0)).slice(0, 100),
      review: {
        waiting: this.unreviewed().filter((r) => r.kind === 'user').length,
        last: this.state.lastReview ?? null,
        error: this.state.reviewError ?? null,
      },
      core: { used: this.coreSize(), max: CORE_BUDGET },
      ledger: this.readLedger(40),
      // Only when and by whom, for the days on the Memory page.
      activity: this.readLedger(5000).filter((e) => e.ts > Date.now() - ACTIVITY_DAYS * DAY).map(({ ts, actor }) => ({ ts, actor })),
    };
  }
}

const newConversation = () => ({ shown: new Map(), projects: new Set(), turns: 0 });

const ONLY_TITLES = 'a line that starts with an id is only a title, recall the id before you do something it may bear on';

/**
 * Guards something, or nobody can say that it does not. Only what somebody
 * judged harmless (`full: false`) and what shows no sign of a safeguard is not:
 * a mistake of the one is caught by the other, and without a judgement nothing
 * is held back.
 */
export const mayGuard = (i) => i.full !== false || safeguard(i.text);

/** Said in full: what may guard something, and what is no longer than a title. */
const saidInFull = (i) => i.kind === 'playbook' || i.text.length <= SHORT || mayGuard(i);

/** Still to be judged by the review. What you pinned is yours to judge. */
export const unjudged = (i) => i.kind !== 'playbook' && !i.pinned && typeof i.full !== 'boolean' && !safeguard(i.text);

/** The title to keep for a new or changed entry, or null: then it is made from the text. */
function titleFor({ kind, text, title }, actor) {
  if (kind === 'playbook') return title;
  const t = String(title ?? '').replace(/\s+/g, ' ').trim();
  // One that says the contrary of the text would be worse than none; you know what you write.
  return !t || (actor !== 'user' && opposed(t, text)) ? null : t;
}

/** The title of an entry: its own, else its first sentence or, when that is too long, its first words. */
export function titleOf(i) {
  if (i.title || i.kind === 'playbook') return i.title;
  const text = i.text.replace(/\s+/g, ' ').trim();
  if (text.length <= SHORT) return text;
  const head = text.slice(0, SHORT);
  const sentence = [...text.slice(0, SHORT + 1).matchAll(/[.;!?](?=\s)/g)].map((m) => m.index).filter((at) => at >= SHORT / 3).at(-1);
  if (sentence) return `${head.slice(0, sentence)} …`;
  const space = text.slice(0, SHORT + 1).lastIndexOf(' ');
  // Some scripts have no spaces; half of a surrogate pair is no character.
  return `${(space >= SHORT / 3 ? head.slice(0, space) : head.replace(/[\ud800-\udbff]$/, '')).replace(/[\s,:–-]+$/u, '')} …`;
}

/** The one line that stands for an item in a conversation. */
const sayingOf = (i) => (i.kind === 'playbook' ? `${i.title}${i.when ? ` (when ${i.when})` : ''}` : saidInFull(i) ? i.text : `${i.id}: ${titleOf(i)}`);

/** The last `n` records of a JSON-lines file; none when it cannot be read. */
function readJsonlTail(file, n) {
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-n).flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return []; // cut short by a crash: only this one is lost
      }
    });
  } catch {
    return [];
  }
}

/** A last line cut short must not swallow the next record. */
function endLine(file) {
  try {
    const text = fs.readFileSync(file);
    if (text.length && text.at(-1) !== 10) fs.appendFileSync(file, '\n');
  } catch {
    /* not there yet */
  }
}

function summarizeArgs(input) {
  if (!input || typeof input !== 'object') return undefined;
  const s = JSON.stringify(input);
  return s.length > 400 ? s.slice(0, 400) + '…' : s;
}
