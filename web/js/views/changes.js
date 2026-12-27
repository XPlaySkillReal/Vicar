// What changed in a thread's folder: its files with their diffs and the last
// commits (changes.js on the server). Part of the thread view. A click on a
// line comments on it; the comments go to the agent as one prompt. What is not
// committed yet can be committed, or discarded file by file.

import { h, clear, icon, timeAgo } from '../dom.js';
import { get, post } from '../api.js';
import { dialog } from '../dialog.js';
import { splitDiff } from '../git-diff.js';
import { dropNotes, lineKey, notesOf, reviewPrompt, setNote } from '../review.js';
import { findThread, tildify } from '../store.js';
import { toast, toastError } from '../toast.js';
import { tr } from '../i18n.js';
import { BranchBar } from './publish.js';

const MAX_LINES = 1500; // per file; more only on request
const OPEN_LINES = 400; // together: a small change shows opened up
const STATE = { new: 'new', deleted: 'deleted', renamed: 'renamed', conflict: 'conflict', changed: 'changed' };

export class ChangesPane {
  constructor(id) {
    this.id = id;
    this.url = `/api/threads/${encodeURIComponent(id)}/changes`;
    this.sendBar = h('div.chg-send', { hidden: true });
    this.content = h('div');
    this.branch = new BranchBar(this);
    this.el = h('div.chg', this.branch.el, this.content, this.sendBar);
    this.renderSend();
  }

  async load() {
    this.branch.load();
    if (this.whole) return this.loadWhole();
    const turn = (this.turn = (this.turn ?? 0) + 1);
    if (!this.content.childNodes.length) clear(this.content, h('div.empty', tr('Loading…')));
    let c;
    try {
      c = await get(this.url);
    } catch (err) {
      if (turn !== this.turn) return;
      this.sig = null;
      clear(this.content, this.bar(), h('div.empty', err.message));
      return;
    }
    if (turn !== this.turn) return;
    // Nothing new: what you opened stays open.
    const sig = JSON.stringify(c);
    if (sig === this.sig) return;
    this.sig = sig;
    // Not under your hands while you write a comment.
    if (this.content.querySelector('.chg-note textarea')) this.waiting = c;
    else this.render(c);
  }

  /** Everything on the branch, committed, against the one it goes into. */
  async loadWhole() {
    const turn = (this.turn = (this.turn ?? 0) + 1);
    this.sig = null;
    try {
      const b = await get(`${this.url.replace(/changes$/, 'branch')}?diff=1`);
      if (turn !== this.turn || this.content.querySelector('.chg-note textarea')) return;
      const again = () => this.whole && this.drawWhole(b);
      this.drawWhole(b);
      this.redraw = again;
    } catch (err) {
      if (turn === this.turn) clear(this.content, h('div.empty', err.message));
    }
  }

  drawWhole(b) {
    const files = this.filesOf(b.diff);
    clear(
      this.content,
      h('p.faint', tr(b.count === 1 ? '1 commit on {branch}, compared with {base}' : '{n} commits on {branch}, compared with {base}', { n: b.count, branch: b.branch ?? '?', base: b.base ?? '?' })),
      files.length ? this.fileEls(files, `branch:${b.head.slice(0, 10)}`) : h('p.faint', tr('No lines to show.')),
      b.truncated ? h('p.faint', tr('There is more: only the first part is shown.')) : null,
      b.commits.length ? h('h3.chg-head', tr('Commits')) : null,
      b.commits.map((k) => this.commitEl(k)),
    );
  }

  showWhole(on) {
    this.whole = on;
    this.redraw = null;
    this.sig = null;
    this.turn = (this.turn ?? 0) + 1; // an answer still on its way is not for this view
    clear(this.content, h('div.empty', tr('Loading…')));
    this.load();
  }

  render(c) {
    this.waiting = null;
    this.shown = c;
    const files = this.filesOf(c.diff, c.files);
    // Comments on lines that are not there any more: still to be sent, or taken off.
    const there = new Set(files.flatMap((f) => [lineKey(f), ...f.lines.map((l) => lineKey(f, l))]));
    const lost = notesOf(this.id).filter((n) => !n.commit && !there.has(n.key));
    clear(
      this.content,
      this.bar(c),
      lost.length ? h('div.chg-lost', h('p.faint', tr('Comments on lines that have changed since:')), lost.map((n) => h('div', h('code', `${n.path}${n.n ? `:${n.n}` : ''}`), this.noteEl(n)))) : null,
      c.files.length ? this.fileEls(files) : h('p.faint', tr('Nothing changed since the last commit.')),
      c.truncated ? h('p.faint', tr('There is more: only the first part is shown.')) : null,
      c.commits.length ? h('h3.chg-head', tr('Last commits')) : null,
      c.commits.map((k) => this.commitEl(k)),
    );
  }

  bar(c = null) {
    return h(
      'div.chg-bar',
      c ? h('span.grow', icon('branch'), h('strong', c.branch ?? ''), ` · ${tildify(c.root)}`, c.ahead ? ` · ${tr('{n} commits not pushed', { n: c.ahead })}` : '') : h('span.grow'),
      c?.files.length ? h('button.btn.small', { type: 'button', onclick: () => this.commit(c) }, icon('check'), tr('Commit')) : null,
      h('button.btn.small.ghost', { type: 'button', onclick: () => this.load() }, icon('refresh'), tr('Refresh')),
    );
  }

  // --- files and lines ------------------------------------------------------------

  filesOf(diff, states = []) {
    const files = splitDiff(diff);
    const stateOf = new Map(states.map((f) => [f.path, f.state]));
    for (const f of files) f.state = stateOf.get(f.path) ?? (states.some((s) => s.path.endsWith('/') && f.path.startsWith(s.path)) ? 'new' : undefined);
    // Listed by git, but without a diff (too many new files, or cut off).
    const have = new Set(files.map((f) => f.path));
    for (const s of states) if (!have.has(s.path) && !s.path.endsWith('/')) files.push({ ...s, add: 0, del: 0, lines: [] });
    return files;
  }

  fileEls(files, commit = null) {
    const open = files.reduce((n, f) => n + f.lines.length, 0) <= OPEN_LINES;
    return files.map((f) => this.fileEl(f, open, commit));
  }

  fileEl(file, open, commit) {
    const body = h('div.chg-body');
    let filled = false;
    const fill = () => {
      if (filled) return;
      filled = true;
      const about = { key: lineKey(file, null, commit), path: file.path, commit };
      const kept = notesOf(this.id).find((n) => n.key === about.key);
      const top = h('div.chg-top', kept ? this.noteEl(kept) : null);
      clear(
        body,
        h(
          'div.row.chg-acts',
          h('button.btn.small.ghost', { type: 'button', onclick: () => top.querySelector('.chg-note') || top.append(this.editor(about)) }, icon('edit'), tr('Comment on this file')),
          commit ? null : h('button.btn.small.ghost', { type: 'button', onclick: () => this.discard(file) }, icon('undo'), tr('Discard')),
        ),
        top,
        file.lines.length ? this.linesEl(file, commit) : h('p.faint', file.binary ? tr('Not a text file.') : tr('No lines to show.')),
      );
    };
    if (open) fill();
    return h(
      'details.chg-file',
      { open, ontoggle: (ev) => ev.target.open && fill() },
      h(
        'summary',
        h('span.chg-path', file.from ? `${file.from} → ${file.path}` : file.path),
        file.state && file.state !== 'changed' ? h('span.badge', tr(STATE[file.state])) : null,
        file.add ? h('span.chg-add', `+${file.add}`) : null,
        file.del ? h('span.chg-del', `−${file.del}`) : null,
      ),
      body,
    );
  }

  linesEl(file, commit) {
    const lineOf = new WeakMap();
    const pre = h('div.chg-lines', {
      title: tr('Click a line to comment on it'),
      onclick: (ev) => {
        const el = ev.target.closest('.chg-line');
        const l = el && lineOf.get(el);
        if (!l || l.op === '@' || String(getSelection())) return; // marking text is no click
        if (el.nextElementSibling?.matches('.chg-note')) return;
        el.after(this.editor({ key: lineKey(file, l, commit), path: file.path, n: l.n, op: l.op, text: l.text, commit }));
        el.nextElementSibling.querySelector('textarea').focus();
      },
    });
    const show = (lines) => {
      const notes = new Map(notesOf(this.id).map((n) => [n.key, n]));
      for (const l of lines) {
        const el = h(`div.chg-line${{ '+': '.add', '-': '.del', '@': '.at' }[l.op] ?? ''}`, l.op === '@' ? l.text : `${l.op}${l.text}`);
        lineOf.set(el, l);
        pre.append(el);
        const note = notes.size && notes.get(lineKey(file, l, commit));
        if (note) pre.append(this.noteEl(note));
      }
    };
    show(file.lines.slice(0, MAX_LINES));
    if (file.lines.length <= MAX_LINES) return pre;
    const more = h('button.btn.small', { type: 'button', onclick: () => (more.remove(), show(file.lines.slice(MAX_LINES))) }, tr('Show {n} more lines', { n: file.lines.length - MAX_LINES }));
    return [pre, more];
  }

  commitEl(k) {
    const body = h('div.chg-commit');
    let asked = false;
    const load = async (ev) => {
      if (!ev.target.open || asked) return;
      asked = true;
      clear(body, h('p.faint', tr('Loading…')));
      try {
        const { diff, truncated } = await get(`${this.url}?commit=${k.hash}`);
        clear(body, diff ? this.fileEls(this.filesOf(diff), k.hash) : h('p.faint', tr('No lines to show.')), truncated ? h('p.faint', tr('There is more: only the first part is shown.')) : null);
      } catch (err) {
        asked = false;
        clear(body, h('p.faint', err.message));
      }
    };
    return h('details.chg-file', { ontoggle: load }, h('summary', h('code', k.hash), h('span.chg-path', k.subject), h('span.faint', timeAgo(k.at))), body);
  }

  // --- comments ---------------------------------------------------------------------

  /** Where a comment is written; in its place afterwards the comment, or nothing. */
  editor(note) {
    const box = h('textarea.input', { rows: 2, placeholder: tr('What should change here?'), 'aria-label': tr('Comment') });
    box.value = note.note ?? '';
    const done = (text) => {
      if (text !== null) setNote(this.id, note, text);
      const kept = notesOf(this.id).find((n) => n.key === note.key);
      if (kept) el.replaceWith(this.noteEl(kept));
      else el.remove();
      this.renderSend();
      if (this.waiting && !this.content.querySelector('.chg-note textarea')) this.render(this.waiting);
    };
    box.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' || (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey))) {
        ev.preventDefault();
        ev.stopPropagation(); // Esc also stops the orchestrator
        done(ev.key === 'Escape' ? null : box.value);
      }
    });
    const el = h('div.chg-note', box, h('div.row', h('button.btn.small.primary', { type: 'button', onclick: () => done(box.value) }, tr('Keep comment')), h('button.btn.small.ghost', { type: 'button', onclick: () => done(null) }, tr('Cancel'))));
    return el;
  }

  noteEl(note) {
    const el = h(
      'div.chg-note',
      h('div.chg-said', note.note),
      h(
        'div.row',
        h('button.btn.small.ghost', { type: 'button', onclick: () => el.replaceWith(this.editor(note)) }, tr('Edit')),
        h('button.btn.small.ghost', { type: 'button', onclick: () => (setNote(this.id, note, ''), el.remove(), this.renderSend()) }, tr('Remove')),
      ),
    );
    return el;
  }

  renderSend() {
    const n = notesOf(this.id).length;
    this.sendBar.hidden = !n;
    clear(this.sendBar, h('span.grow', tr('Comments: {n}', { n })), h('button.btn.small.primary', { type: 'button', onclick: (ev) => this.send(ev.currentTarget) }, icon('send'), tr('Send to the agent')));
  }

  async send(button) {
    const notes = notesOf(this.id);
    // An agent at work, or with a question open, gets them after that.
    const later = findThread(this.id)?.status !== 'idle';
    button.disabled = true;
    try {
      await post(`/api/threads/${encodeURIComponent(this.id)}/send`, { text: reviewPrompt(notes) });
    } catch (err) {
      button.disabled = false;
      return toastError(err);
    }
    dropNotes(this.id);
    this.renderSend();
    if (this.redraw) this.redraw();
    else if (this.waiting || this.shown) this.render(this.waiting ?? this.shown);
    toast(later ? tr('The agent gets your comments when its turn is over.') : tr('Your comments are with the agent.'), { timeout: 4000 });
  }

  // --- commit and discard ---------------------------------------------------------------

  atWork() {
    return findThread(this.id)?.status !== 'idle' ? h('p.close-warn', tr('The agent is still working in this folder.')) : null;
  }

  commit(c) {
    const box = h('textarea.input#chg-msg', { rows: 3, required: true, placeholder: tr('What the commit does') });
    dialog(tr('Commit all changes'), [this.atWork(), h('p', tr('{n} entries on the branch {branch}, as shown here. Nothing is pushed.', { n: c.files.length, branch: c.branch ?? '?' })), h('div.field', h('label', { for: 'chg-msg' }, tr('Message')), box)], {
      submit: tr('Commit'),
      onSubmit: async () => {
        await this.change('commit', { message: box.value });
        toast(tr('Committed.'), { timeout: 3000 });
      },
    });
  }

  discard(file) {
    dialog(tr('Discard the changes in this file?'), [this.atWork(), h('p', h('code', file.path)), h('p', tr('It goes back to the last commit. The changes are kept in the git stash; "git stash list" shows them.'))], {
      submit: tr('Discard'),
      danger: true,
      onSubmit: () => this.change('discard', { path: file.path }),
    });
  }

  async change(what, body) {
    try {
      await post(`${this.url}/${what}`, { ...body, seen: this.shown.seen });
    } finally {
      this.load(); // also when it changed meanwhile: that is what you have to look at
    }
  }
}

/** What one turn changed, however much has happened since. Comments go the same way. */
export class TurnChanges extends ChangesPane {
  constructor(id, item, file = null) {
    super(id);
    this.branch.el.remove(); // a turn is not a branch
    this.item = item;
    this.file = file;
  }

  async load() {
    clear(this.content, h('div.empty', tr('Loading…')));
    try {
      const { diff, truncated } = await get(`/api/threads/${encodeURIComponent(this.id)}/diff?item=${encodeURIComponent(this.item.id)}`);
      this.shown = { diff, truncated };
      this.render();
    } catch (err) {
      clear(this.content, h('div.empty', err.message));
    }
  }

  render() {
    const { diff, truncated } = this.shown;
    const files = this.filesOf(diff);
    // Marked as belonging to a state of its own, so nothing here can be discarded.
    clear(this.content, files.length ? this.fileEls(files, `turn:${this.item.to.slice(0, 10)}`) : h('p.faint', tr('No lines to show.')), truncated ? h('p.faint', tr('There is more: only the first part is shown.')) : null);
    const at = this.file ? files.findIndex((f) => f.path === this.file) : -1;
    if (at < 0) return;
    const el = this.content.querySelectorAll('.chg-file')[at];
    el.open = true;
    requestAnimationFrame(() => el.scrollIntoView({ block: 'start' }));
  }
}
