// What the Souffleur keeps, as plain files in data/souffleur/:
//
//   prompts.json      your prompts, each with all its revisions
//   notes.json        background on your projects and setup, with revisions
//   learnings.json    rules learned from you; every change is in ledger.jsonl
//   feedback.jsonl    your edits, ratings and follow-up instructions
//   dispatches.jsonl  tasks the orchestrator sent while the rules were on

import path from 'node:path';
import { EventEmitter } from 'node:events';
import { paths, holdsList, readKept, writeFileAtomic } from '../config.js';
import { randomToken } from '../crypto.js';
import { hasSecret, similarity, tokens, unsafeRule } from '../memory/gate.js';
import { appendJsonl, readJsonl } from './jsonl.js';
import { TARGETS } from './rules.js';
import { tr } from '../../web/js/i18n.js';

export const PROMPT_STATUS = ['draft', 'ready', 'archived'];
export const LEARNING_STATUS = ['proposed', 'active', 'paused', 'archived'];
const SCOPES = ['all', 'manual', 'task'];
const MAX_TEXT = 100000;
const MAX_NOTE = 12000;
const MAX_LEARNING = 400;

export function bad(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

const cleanTags = (tags) => [...new Set((Array.isArray(tags) ? tags : String(tags ?? '').split(',')).map((t) => String(t).trim().replace(/^#/, '').slice(0, 40)).filter(Boolean))].slice(0, 20);
const cleanTitle = (t, fallback) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || fallback;
const titleFrom = (text) => cleanTitle(String(text).trim().split('\n')[0].slice(0, 60), tr('Untitled'));

export class SouffleurStore extends EventEmitter {
  constructor(dir = paths.souffleurDir) {
    super();
    this.files = Object.fromEntries(
      Object.entries({ prompts: 'prompts.json', notes: 'notes.json', learnings: 'learnings.json', ledger: 'ledger.jsonl', feedback: 'feedback.jsonl', dispatches: 'dispatches.jsonl' }).map(([k, f]) => [k, path.join(dir, f)]),
    );
    this.prompts = readKept(this.files.prompts, { items: [] }, holdsList('items')).items;
    this.notes = readKept(this.files.notes, { items: [] }, holdsList('items')).items;
    this.learnings = readKept(this.files.learnings, { items: [] }, holdsList('items')).items;
  }

  save(what) {
    writeFileAtomic(this.files[what], JSON.stringify({ items: this[what] }, null, 1));
    this.emit('change', what);
  }

  find(what, id) {
    const item = this[what].find((x) => x.id === id);
    if (!item) throw bad(tr('That entry no longer exists.'), 404);
    return item;
  }

  // --- prompts ---------------------------------------------------------------------

  text(value) {
    const t = String(value ?? '').trim();
    if (!t) throw bad(tr('The prompt is empty.'));
    if (t.length > MAX_TEXT) throw bad(tr('That is too long (at most {n} characters).', { n: MAX_TEXT }));
    return t;
  }

  /** `how`: { kind: 'enhance'|'edit'|'restore'|'branch'|'dispatch', input, instruction, rules, notes, learned, … } */
  addPrompt({ title, target = 'auto', tags = [], text, parent = null, how = {} }) {
    const now = Date.now();
    const t = this.text(text);
    const p = {
      id: 'p_' + randomToken(6),
      title: cleanTitle(title, titleFrom(t)),
      target: TARGETS.includes(target) ? target : 'auto',
      tags: cleanTags(tags),
      status: 'draft',
      parent,
      createdAt: now,
      updatedAt: now,
      revisions: [{ rev: 1, ts: now, text: t, ...how }],
    };
    this.prompts.push(p);
    this.save('prompts');
    return p;
  }

  addRevision(id, text, how) {
    const p = this.find('prompts', id);
    const now = Date.now();
    p.revisions.push({ rev: p.revisions.at(-1).rev + 1, ts: now, text: this.text(text), ...how });
    p.updatedAt = now;
    this.save('prompts');
    return p;
  }

  revision(p, rev) {
    const r = rev === undefined || rev === null ? p.revisions.at(-1) : p.revisions.find((x) => x.rev === Number(rev));
    if (!r) throw bad(tr('That revision does not exist.'), 404);
    return r;
  }

  updatePrompt(id, { title, tags, status, target }) {
    const p = this.find('prompts', id);
    if (title !== undefined) p.title = cleanTitle(title, p.title);
    if (tags !== undefined) p.tags = cleanTags(tags);
    if (PROMPT_STATUS.includes(status)) p.status = status;
    if (TARGETS.includes(target)) p.target = target;
    p.updatedAt = Date.now();
    this.save('prompts');
    return p;
  }

  /** Going back never loses anything: the old text becomes the newest revision. */
  restorePrompt(id, rev) {
    const old = this.revision(this.find('prompts', id), rev);
    const { rules, notes, learned } = old;
    return this.addRevision(id, old.text, { kind: 'restore', from: old.rev, rules, notes, learned });
  }

  branchPrompt(id, rev) {
    const p = this.find('prompts', id);
    const old = this.revision(p, rev);
    const { rules, notes, learned } = old;
    return this.addPrompt({
      title: tr('{title} (copy)', { title: p.title }),
      target: p.target,
      tags: p.tags,
      text: old.text,
      parent: { id: p.id, rev: old.rev, title: p.title },
      how: { kind: 'branch', rules, notes, learned },
    });
  }

  remove(what, id) {
    this.find(what, id);
    this[what] = this[what].filter((x) => x.id !== id);
    this.save(what);
  }

  listPrompts({ q = '', target, status, tag } = {}) {
    const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
    return this.prompts
      .filter((p) => (!target || p.target === target) && (status ? p.status === status : p.status !== 'archived') && (!tag || p.tags.includes(tag)))
      .filter((p) => {
        const hay = [p.title, ...p.tags, p.revisions.at(-1).text, p.revisions[0].input].join('\n').toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ revisions, ...p }) => ({ ...p, revs: revisions.length, preview: revisions.at(-1).text.slice(0, 220) }));
  }

  allTags() {
    return [...new Set(this.prompts.flatMap((p) => p.tags))].sort((a, b) => a.localeCompare(b));
  }

  // --- notes -----------------------------------------------------------------------

  noteFields({ title, text, tags, folder, always }) {
    const body = String(text ?? '').trim();
    if (!body) throw bad(tr('The note is empty.'));
    if (body.length > MAX_NOTE) throw bad(tr('That is too long (at most {n} characters).', { n: MAX_NOTE }));
    const f = { title: cleanTitle(title, titleFrom(body)), text: body, tags: cleanTags(tags), folder: String(folder ?? '').trim().replace(/(.)\/+$/, '$1').slice(0, 300), always: always === true };
    if (hasSecret([f.title, f.text, f.tags.join(' '), f.folder].join('\n'))) throw bad(tr('This looks like it contains a password or key. Notes go into prompts, so leave it out.'));
    return f;
  }

  saveNote(id, fields) {
    const now = Date.now();
    if (!id) {
      const f = this.noteFields(fields);
      const n = { id: 'n_' + randomToken(6), ...f, createdAt: now, updatedAt: now, revisions: [{ rev: 1, ts: now, ...f }] };
      this.notes.push(n);
      this.save('notes');
      return n;
    }
    const n = this.find('notes', id);
    const f = this.noteFields({ ...n, ...fields });
    const last = n.revisions.at(-1);
    if (Object.keys(f).every((k) => JSON.stringify(f[k]) === JSON.stringify(last[k]))) return n;
    Object.assign(n, f, { updatedAt: now });
    n.revisions.push({ rev: last.rev + 1, ts: now, ...f });
    this.save('notes');
    return n;
  }

  restoreNote(id, rev) {
    const { title, text, tags, folder, always } = this.revision(this.find('notes', id), rev);
    return this.saveNote(id, { title, text, tags, folder, always });
  }

  /** Notes that bear on a text (and the folder it is about, with its project), best first, with the reason. */
  matchNotes({ text = '', cwd = '', project = '' }) {
    const about = (folder) => [cwd, project].some((d) => d && (d === folder || d.startsWith(`${folder}/`)));
    const said = new Set(tokens(text).flatMap((w) => [w, ...w.split(/[/._-]+/)]).filter((w) => w.length > 2));
    const out = [];
    for (const n of this.notes) {
      const names = tokens(`${n.title} ${n.tags.join(' ')} ${n.folder.split('/').pop()}`).filter((w) => w.length > 2);
      const named = names.find((w) => said.has(w));
      const shared = [...new Set(tokens(n.text))].filter((w) => w.length > 4 && said.has(w));
      if (n.folder && about(n.folder)) out.push({ note: n, score: 3, reason: tr('about this folder') });
      else if (n.always) out.push({ note: n, score: 2.5, reason: tr('always included') });
      else if (named) out.push({ note: n, score: 2, reason: tr('mentions “{word}”', { word: named }) });
      else if (shared.length >= 3) out.push({ note: n, score: 1, reason: tr('mentions “{word}”', { word: shared.slice(0, 2).join(', ') }) });
    }
    return out.sort((a, b) => b.score - a.score || b.note.updatedAt - a.note.updatedAt);
  }

  exportNotes() {
    return this.notes
      .map((n) => `<!-- vicar-note ${JSON.stringify({ tags: n.tags, folder: n.folder, always: n.always }).replace(/-->/g, '--\\u003e')} -->\n# ${n.title}\n\n${n.text}\n`)
      .join('\n');
  }

  /** Markdown in: Vicar's own export, or any file (one note per top-level heading). */
  importNotes(markdown) {
    const found = parseNotes(String(markdown ?? ''));
    if (!found.length) throw bad(tr('There is nothing to import in that file.'));
    found.forEach((n) => this.noteFields(n)); // all or nothing
    let added = 0;
    let updated = 0;
    for (const n of found) {
      const old = this.notes.find((x) => x.title === cleanTitle(n.title, titleFrom(n.text)));
      const before = old?.revisions.length;
      const saved = this.saveNote(old?.id, n);
      if (!old) added++;
      else if (saved.revisions.length > before) updated++;
    }
    return { added, updated };
  }

  // --- learned rules -----------------------------------------------------------------

  log(entry) {
    return appendJsonl(this.files.ledger, { id: 'l_' + randomToken(6), ts: Date.now(), ...entry });
  }

  ledger(n = 100) {
    return readJsonl(this.files.ledger, n).reverse();
  }

  learningText(text) {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!t) throw bad(tr('The rule is empty.'));
    if (t.length > MAX_LEARNING) throw bad(tr('That is too long (at most {n} characters).', { n: MAX_LEARNING }));
    if (hasSecret(t)) throw bad(tr('This looks like it contains a password or key.'));
    if (unsafeRule(t)) throw bad(tr('A learned rule must not switch off confirmations or run risky commands.'));
    return t;
  }

  addLearning({ text, scope = 'all', status = 'active', evidence = [], why = '', replaces = null }, actor = 'user') {
    const now = Date.now();
    const item = {
      id: 'g_' + randomToken(6),
      text: this.learningText(text),
      scope: SCOPES.includes(scope) ? scope : 'all',
      status,
      evidence,
      why: String(why ?? '').slice(0, 300),
      replaces,
      source: actor,
      createdAt: now,
      updatedAt: now,
    };
    this.learnings.push(item);
    this.log({ actor, op: 'add', itemId: item.id, before: null, after: structuredClone(item) });
    this.save('learnings');
    return item;
  }

  updateLearning(id, { text, scope, status }, reason = null) {
    const item = this.find('learnings', id);
    const before = structuredClone(item);
    if (text !== undefined) item.text = this.learningText(text);
    if (SCOPES.includes(scope)) item.scope = scope;
    if (LEARNING_STATUS.includes(status)) item.status = status;
    item.updatedAt = Date.now();
    this.log({ actor: 'user', op: 'update', itemId: id, before, after: structuredClone(item), reason });
    this.save('learnings');
    // Approving a better version retires the one it replaces.
    if (before.status === 'proposed' && item.status === 'active' && item.replaces) {
      const old = this.learnings.find((x) => x.id === item.replaces && x.status !== 'archived');
      if (old) this.updateLearning(old.id, { status: 'archived' }, tr('replaced by a newer rule'));
    }
    return item;
  }

  /** Put a rule back to how it was before one change. */
  undoLearning(ledgerId) {
    const entry = this.ledger(2000).find((e) => e.id === ledgerId);
    if (!entry) throw bad(tr('That change is no longer in the history.'), 404);
    const i = this.learnings.findIndex((x) => x.id === entry.itemId);
    const now = i >= 0 ? structuredClone(this.learnings[i]) : null;
    if (!entry.before) {
      if (i >= 0) this.learnings.splice(i, 1);
    } else {
      const back = { ...structuredClone(entry.before), updatedAt: Date.now() };
      if (i >= 0) this.learnings[i] = back;
      else this.learnings.push(back);
    }
    this.log({ actor: 'user', op: 'undo', itemId: entry.itemId, before: now, after: entry.before });
    this.save('learnings');
  }

  activeLearnings(mode) {
    return this.learnings.filter((l) => l.status === 'active' && (l.scope === 'all' || l.scope === mode));
  }

  /** Too close to a rule that is there, or that you turned down before. */
  knowsLearning(text, except = null) {
    return this.learnings.some((l) => l.id !== except && similarity(l.text, text) >= 0.6);
  }

  // --- feedback and dispatches ---------------------------------------------------------

  addFeedback(rec) {
    const saved = appendJsonl(this.files.feedback, { id: 'f_' + randomToken(6), ts: Date.now(), ...rec });
    this.emit('feedback', saved);
    return saved;
  }

  feedback(n = 1000) {
    return readJsonl(this.files.feedback, n);
  }

  /** The latest rating of each prompt revision and dispatch: Map(key -> record). */
  ratings(list = this.feedback()) {
    return new Map(list.filter((f) => f.kind === 'rating').map((f) => [refKey(f.ref), f]));
  }

  publicLearnings() {
    const feedback = this.feedback();
    const score = new Map();
    for (const r of this.ratings(feedback).values()) {
      for (const id of r.learned ?? []) {
        const s = score.get(id) ?? { up: 0, down: 0 };
        if (r.rating > 0) s.up++;
        else if (r.rating < 0) s.down++;
        score.set(id, s);
      }
    }
    const byId = new Map(feedback.map((f) => [f.id, f]));
    return this.learnings.map((l) => ({
      ...l,
      ...(score.get(l.id) ?? { up: 0, down: 0 }),
      evidence: l.evidence.map((id) => byId.get(id)).filter(Boolean).map(({ id, ts, kind, ref, text, comment }) => ({ id, ts, kind, ref, text: text ?? comment ?? null })),
    }));
  }

  addDispatch(rec) {
    const saved = appendJsonl(this.files.dispatches, rec);
    this.emit('change', 'dispatches');
    return saved;
  }

  dispatches(n = 200) {
    const feedback = this.feedback();
    const ratings = this.ratings(feedback);
    const corrections = new Map(feedback.filter((f) => f.kind === 'correction').map((f) => [f.ref.id, f.after]));
    return readJsonl(this.files.dispatches, n)
      .reverse()
      .map((d) => {
        const r = ratings.get(refKey({ type: 'dispatch', id: d.id }));
        return { ...d, rating: r?.rating ?? 0, comment: r?.comment ?? '', correction: corrections.get(d.id) ?? null };
      });
  }

  dispatch(id) {
    const d = this.dispatches(5000).find((x) => x.id === id);
    if (!d) throw bad(tr('That entry no longer exists.'), 404);
    return d;
  }
}

export const refKey = (ref) => `${ref.type}:${ref.id}:${ref.rev ?? ''}`;

export function parseNotes(md) {
  const text = md.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const own = [...text.matchAll(/^<!-- vicar-note (.*) -->$/gm)];
  const split = (body, meta = {}) => {
    const m = /^\s*#\s+(.+)\n?/.exec(body);
    return { ...meta, title: m?.[1].trim() ?? '', text: (m ? body.slice(m[0].length) : body).trim() };
  };
  if (own.length) {
    return own.map((m, i) => {
      let meta = {};
      try {
        const j = JSON.parse(m[1]);
        meta = { tags: j.tags, folder: j.folder, always: j.always };
      } catch {
        /* a hand-edited marker: keep the note */
      }
      return split(text.slice(m.index + m[0].length, own[i + 1]?.index), meta);
    }).filter((n) => n.text);
  }
  const parts = [''];
  let fence = false;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && /^#\s+\S/.test(line)) parts.push('');
    parts[parts.length - 1] += line + '\n';
  }
  return parts.map((p) => split(p)).filter((n) => n.text);
}
