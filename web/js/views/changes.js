// What changed in a session's folder: its files with their diffs and the last
// commits (changes.js on the server). Part of the session view.

import { h, clear, icon, timeAgo } from '../dom.js';
import { get } from '../api.js';
import { splitDiff } from '../git-diff.js';
import { tildify } from '../store.js';
import { tr } from '../i18n.js';

const MAX_LINES = 1500; // per file; more only on request
const OPEN_LINES = 400; // together: a small change shows opened up
const STATE = { new: 'new', deleted: 'deleted', renamed: 'renamed', conflict: 'conflict', changed: 'changed' };

function linesEl(file) {
  const pre = h('div.chg-lines');
  const show = (lines) => pre.append(...lines.map((l) => h(`div.chg-line${{ '+': '.add', '-': '.del', '@': '.at' }[l.op] ?? ''}`, l.op === '@' ? l.text : `${l.op}${l.text}`)));
  show(file.lines.slice(0, MAX_LINES));
  if (file.lines.length > MAX_LINES) {
    const more = h('button.btn.small', { type: 'button', onclick: () => (more.remove(), show(file.lines.slice(MAX_LINES))) }, tr('Show {n} more lines', { n: file.lines.length - MAX_LINES }));
    pre.after(more);
    return [pre, more];
  }
  return pre;
}

function fileEl(file, open) {
  const body = h('div.chg-body');
  let filled = false;
  const fill = () => {
    if (filled) return;
    filled = true;
    clear(body, file.lines.length ? linesEl(file) : h('p.faint', file.binary ? tr('Not a text file.') : tr('No lines to show.')));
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

function diffEls(diff, states = []) {
  const files = splitDiff(diff);
  const stateOf = new Map(states.map((f) => [f.path, f.state]));
  for (const f of files) f.state = stateOf.get(f.path) ?? (states.some((s) => s.path.endsWith('/') && f.path.startsWith(s.path)) ? 'new' : undefined);
  // Listed by git, but without a diff (too many new files, or cut off).
  const have = new Set(files.map((f) => f.path));
  for (const s of states) if (!have.has(s.path) && !s.path.endsWith('/')) files.push({ ...s, add: 0, del: 0, lines: [] });
  const open = files.reduce((n, f) => n + f.lines.length, 0) <= OPEN_LINES;
  return files.map((f) => fileEl(f, open));
}

export class ChangesPane {
  constructor(id) {
    this.url = `/api/sessions/${encodeURIComponent(id)}/changes`;
    this.el = h('div.chg');
  }

  async load() {
    const turn = (this.turn = (this.turn ?? 0) + 1);
    if (!this.el.childNodes.length) clear(this.el, h('div.term-empty', tr('Loading…')));
    let c;
    try {
      c = await get(this.url);
    } catch (err) {
      if (turn === this.turn) clear(this.el, this.bar(), h('div.term-empty', err.message));
      return;
    }
    if (turn !== this.turn) return;
    // Nothing new: what you opened stays open.
    const sig = JSON.stringify(c);
    if (sig === this.sig) return;
    this.sig = sig;
    clear(
      this.el,
      this.bar(c),
      c.files.length ? diffEls(c.diff, c.files) : h('p.faint', tr('Nothing changed since the last commit.')),
      c.truncated ? h('p.faint', tr('There is more: only the first part is shown.')) : null,
      c.commits.length ? h('h3.chg-head', tr('Last commits')) : null,
      c.commits.map((k) => this.commitEl(k)),
    );
  }

  bar(c = null) {
    return h(
      'div.chg-bar',
      c ? h('span.grow', icon('branch'), h('strong', c.branch ?? ''), ` · ${tildify(c.root)}`, c.ahead ? ` · ${tr('{n} commits not pushed', { n: c.ahead })}` : '') : h('span.grow'),
      h('button.btn.small.ghost', { type: 'button', onclick: () => this.load() }, icon('refresh'), tr('Refresh')),
    );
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
        clear(body, diff ? diffEls(diff) : h('p.faint', tr('No lines to show.')), truncated ? h('p.faint', tr('There is more: only the first part is shown.')) : null);
      } catch (err) {
        asked = false;
        clear(body, h('p.faint', err.message));
      }
    };
    return h('details.chg-file', { ontoggle: load }, h('summary', h('code', k.hash), h('span.chg-path', k.subject), h('span.faint', timeAgo(k.at))), body);
  }
}
