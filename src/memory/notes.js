// The orchestrator's second brain: Markdown notes it looks up when it needs
// them. Unlike memory (memory.js), nothing in here is put in front of a turn:
// when your words touch a note, the orchestrator gets its title, once per
// conversation, and `recall "<title>"` brings the text.
//
// The folder is a plain Obsidian vault: one file per note, named after its
// title, [[links]] between them, #tags in the text, deleted notes in .trash.
// Files edited from outside count at the next look.

import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DATA_DIR, ensureDir, writeFileAtomic } from '../config.js';
import { matches, scanText, similarity, tokens } from './gate.js';
import { tr } from '../../web/js/i18n.js';

export const MAX_NOTE = 20000; // characters
const MAX_NOTES = 1000;
const PAGE = 2500; // characters of a note per look
const MAX_TITLE = 80;
const MAX_NAME_BYTES = 200; // a file name has at most 255, and the trash adds a date

const linksIn = (text) => [...new Set([...text.matchAll(/\[\[([^\]|#\n]+)(?:[#|][^\]\n]*)?\]\]/g)].map((m) => m[1].trim()))];
/** The lines of a note, and which of them are headings ("# x" in a code block is a comment). */
function outline(text) {
  let fence = null;
  return text.split('\n').map((line) => {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = null;
      return { line, level: 0 };
    }
    if (mark) fence = mark;
    const m = mark ? null : /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    return { line, level: m ? m[1].length : 0, heading: m?.[2] };
  });
}
const headingsIn = (text) => outline(text).filter((l) => l.level).map((l) => l.heading);
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/** A title that is also a file name everywhere, and a link target in Obsidian. */
export function cleanTitle(title) {
  return String(title ?? '')
    .normalize('NFC')
    .replace(/[\\/:*?"<>|#^[\]\p{Cc}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();
}

export class Notes extends EventEmitter {
  constructor(dir = path.join(DATA_DIR, 'notes')) {
    super();
    this.dir = dir;
    ensureDir(dir);
    this.cache = new Map(); // file name -> {title, text, at, size}
    this.hinted = new Set();
  }

  /** All notes, newest first. Only files that changed are read again. */
  all() {
    const seen = new Set();
    for (const f of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith('.md') || f.name.startsWith('.')) continue;
      try {
        const file = path.join(this.dir, f.name);
        const { mtimeMs: at, size } = fs.statSync(file);
        const known = this.cache.get(f.name);
        if (known?.at !== at || known.size !== size) this.cache.set(f.name, { file, title: f.name.slice(0, -3).normalize('NFC'), text: fs.readFileSync(file, 'utf8'), at, size });
        seen.add(f.name);
      } catch {
        /* gone meanwhile */
      }
    }
    for (const name of this.cache.keys()) if (!seen.has(name)) this.cache.delete(name);
    return [...this.cache.values()].sort((a, b) => b.at - a.at);
  }

  get(title) {
    const t = cleanTitle(title);
    if (!t) return null;
    // A file named elsewhere may have a name Vicar would not give it ("C# tips").
    const raw = String(title).normalize('NFC').trim();
    const all = this.all();
    return all.find((n) => same(n.title, raw)) ?? all.find((n) => same(cleanTitle(n.title), t)) ?? null;
  }

  file(title) {
    return path.join(this.dir, `${title}.md`);
  }

  /** The old version stays in .trash. */
  bin(note) {
    const trash = path.join(this.dir, '.trash');
    ensureDir(trash);
    const name = `${note.title} ${new Date().toISOString().replace(/[:.]/g, '-')}`;
    for (let k = 1; ; k++) {
      try {
        return fs.copyFileSync(note.file, path.join(trash, `${name}${k > 1 ? ` ${k}` : ''}.md`), fs.constants.COPYFILE_EXCL);
      } catch (err) {
        if (err.code !== 'EEXIST') throw err; // two in the same moment
      }
    }
  }

  /** Create a note, add to the one with that title, or `replace` its text. `fresh`: only if there is none. Throws with the reason. */
  write(title, text, { replace = false, fresh = false } = {}) {
    const name = cleanTitle(title);
    const body = String(text ?? '').trim();
    if (!name || !body) throw new Error(tr('A note needs a title and a text.'));
    if (name.length > MAX_TITLE || Buffer.byteLength(name) > MAX_NAME_BYTES) throw new Error(tr('The title is too long.'));
    const why = scanText(`${name}\n${body}`);
    if (why) throw new Error(tr('Not saved: {reason}.', { reason: tr(why) }));
    const old = this.get(title);
    if (old && fresh) throw new Error(tr('There is already a note with this title.'));
    if (!old && this.cache.size >= MAX_NOTES) throw new Error(tr('There are already {n} notes.', { n: MAX_NOTES }));
    const next = old && !replace ? `${old.text.trimEnd()}\n\n${body}` : body;
    if (next.length > MAX_NOTE) throw new Error(tr('The note is too long. Split it into several and link them.'));
    if (old && replace && old.text.trim() !== body) this.bin(old);
    const kept = old?.title ?? name;
    writeFileAtomic(old?.file ?? this.file(name), `${next}\n`);
    this.emit('change');
    return { title: kept, created: !old, size: next.length };
  }

  remove(title) {
    const note = this.get(title);
    if (!note) return false;
    this.bin(note);
    fs.unlinkSync(note.file);
    this.emit('change');
    return true;
  }

  /** Notes about `query`, best first: rare words count more, the title most. */
  find(query, limit = 5) {
    const want = [...new Set(tokens(query))];
    const all = this.all();
    if (!want.length || !all.length) return [];
    const hits = all
      .map((n) => ({ n, title: want.filter((w) => matches(w, n.title)), body: want.filter((w) => matches(w, n.text)) }))
      .filter((x) => x.title.length || x.body.length);
    const weight = Object.fromEntries(want.map((w) => [w, Math.log(1 + all.length / (1 + hits.filter((x) => x.body.includes(w) || x.title.includes(w)).length)) + 0.1]));
    const sum = (words) => words.reduce((s, w) => s + weight[w], 0);
    return hits
      .map(({ n, title, body }) => ({ title: n.title, line: lineWith(n.text, body), score: 3 * sum(title) + sum(body) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /** A note for the orchestrator, or null: `Title`, or `Title#Heading` for one section of it. */
  open(ref, from = 0) {
    const whole = String(ref ?? '').replace(/^\s*\[\[|\]\]\s*$/g, '').trim();
    const exact = this.all().find((n) => same(n.title, whole)); // its title may have a # of its own
    const [title, heading] = exact ? [whole] : whole.split('#', 2);
    const note = exact ?? this.get(title);
    if (!note) return null;
    let text = note.text.trim();
    if (heading?.trim()) {
      const part = section(text, heading.trim());
      if (part === null) return `"${note.title}" has no section "${heading.trim()}". Sections: ${headingsIn(text).join('; ') || 'none'}`;
      text = part;
    }
    const start = Math.max(0, from);
    const end = start + PAGE;
    const out = [`# ${note.title}${heading ? ` > ${heading.trim()}` : ''}`, text.slice(start, end)];
    if (text.length > end) {
      const rest = headingsIn(text.slice(end));
      out.push(`[${text.length - end} more characters: recall "${ref}" --from ${end}${rest.length && !heading ? `, or one section as "${note.title}#<heading>": ${rest.slice(0, 15).join('; ')}` : ''}]`);
    }
    // What the shown text links to is in it already.
    const back = this.all().filter((n) => n !== note && linksIn(n.text).some((l) => same(l, note.title))).map((n) => n.title);
    if (back.length && !start) out.push(`Linked from: ${back.slice(0, 8).join('; ')}`);
    return out.join('\n');
  }

  /** Search results for the orchestrator: a title and a line each. */
  search(query) {
    return this.find(query).map((x) => `note "${x.title}"${x.line ? `: ${x.line}` : ''}`);
  }

  /** Another note about the same thing, by its title. */
  similar(title) {
    return this.all().find((n) => !same(n.title, cleanTitle(title)) && similarity(n.title, title) >= 0.5)?.title ?? null;
  }

  /** One line naming the notes your words touch, each once per conversation; else null. */
  hint(words, { fresh = false } = {}) {
    if (fresh) this.hinted.clear();
    const titles = this.all()
      .filter((n) => !this.hinted.has(n.title))
      .map((n) => ({ t: n.title, hit: matches(n.title, words), of: new Set(tokens(n.title)).size }))
      .filter((x) => x.hit && x.hit >= Math.min(2, x.of))
      .sort((a, b) => b.hit - a.hit)
      .slice(0, 3)
      .map((x) => x.t);
    for (const t of titles) this.hinted.add(t);
    return titles.length ? `[Vicar] Notes you have on this (recall by title if you need one): ${titles.map((t) => `"${t}"`).join(', ')}` : null;
  }

  publicState() {
    return this.all().map((n) => ({ title: n.title, at: n.at, size: n.text.length, links: linksIn(n.text) }));
  }
}

function section(text, heading) {
  const lines = outline(text);
  const at = lines.findIndex((l) => l.level && same(l.heading, heading));
  if (at < 0) return null;
  const end = lines.findIndex((l, i) => i > at && l.level && l.level <= lines[at].level);
  return lines.slice(at + 1, end < 0 ? undefined : end).map((l) => l.line).join('\n').trim();
}

function lineWith(text, words) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const best = lines.map((l) => ({ l, n: matches(words.join(' '), l) })).sort((a, b) => b.n - a.n)[0]?.l ?? '';
  return best.length > 140 ? `${best.slice(0, 140)}…` : best;
}
