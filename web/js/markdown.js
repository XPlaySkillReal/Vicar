// Markdown as agents write it: taken apart into blocks (pure, tested) and drawn
// as elements. No HTML of theirs ever gets into the page.

import { h, icon } from './dom.js';
import { copy as copyText } from './clipboard.js';
import { tr } from './i18n.js';

const LIST_START = /^(\s*)([-*+•◦▪]|\d{1,3}[.)])\s+/;
const TABLE_ISH = /^\s*[│┃┌┐└┘├┤┬┴┼╭╮╰╯║╔╗╚╝|]/;

function dedent(lines) {
  const ind = lines.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length);
  const n = ind.length ? Math.min(...ind) : 0;
  return lines.map((l) => l.slice(Math.min(n, l.length - l.trimStart().length)));
}

/**
 * Markdown blocks of a message: paragraphs, headings, lists, code, tables,
 * quotes and rules. Inline marks are left in the text (inlineTokens).
 */
const MAX_NESTING = 12; // quotes and lists in each other; deeper ones stay text

export function markdownBlocks(text, depth = 0) {
  if (depth > MAX_NESTING) return [{ t: 'p', text: String(text) }];
  const lines = String(text).split('\n');
  const out = [];
  let i = 0;
  const para = [];
  const flush = () => {
    if (para.length) out.push({ t: 'p', text: para.join('\n') });
    para.length = 0;
  };
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    let m;
    if (!trimmed) {
      flush();
      i++;
    } else if ((m = /^\s*(```+|~~~+)\s*([\w+#.-]*)/.exec(line))) {
      flush();
      const fence = m[1];
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) code.push(lines[i++]);
      i++;
      out.push({ t: 'code', lang: m[2], text: dedent(code).join('\n') });
    } else if ((m = /^(#{1,6})\s+(.*)$/.exec(trimmed))) {
      flush();
      out.push({ t: 'h', level: m[1].length, text: m[2].replace(/\s+#+$/, '') });
      i++;
    } else if (/^([-*_─])(\s*\1){2,}$/.test(trimmed)) {
      flush();
      out.push({ t: 'hr' });
      i++;
    } else if (/^\|.*\|$/.test(trimmed) && /^\|?\s*:?-{2,}/.test(lines[i + 1]?.trim() ?? '')) {
      flush();
      const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const head = cells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) rows.push(cells(lines[i++]));
      out.push({ t: 'table', head, rows });
    } else if (TABLE_ISH.test(line) && !/^\s*\|/.test(line)) {
      flush();
      const pre = [];
      while (i < lines.length && lines[i].trim() && TABLE_ISH.test(lines[i])) pre.push(lines[i++]);
      out.push({ t: 'pre', text: dedent(pre).join('\n') });
    } else if (/^>\s?/.test(trimmed)) {
      flush();
      const q = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push({ t: 'quote', blocks: markdownBlocks(q.join('\n'), depth + 1) });
    } else if (LIST_START.test(line)) {
      flush();
      const ordered = /\d/.test(LIST_START.exec(line)[2]);
      const base = LIST_START.exec(line)[1].length;
      const items = [];
      while (i < lines.length) {
        const l = lines[i];
        const lm = LIST_START.exec(l);
        if (lm && lm[1].length <= base + 1 && /\d/.test(lm[2]) === ordered) {
          items.push({ text: l.slice(lm[0].length), sub: [], n: ordered ? parseInt(lm[2], 10) : null });
          i++;
        } else if (lm && lm[1].length > base + 1 && items.length) {
          items.at(-1).sub.push(l);
          i++;
        } else if (l.trim() && /^\s+/.test(l) && items.length) {
          const last = items.at(-1);
          if (last.sub.length) last.sub.push(l);
          else last.text += '\n' + l.trim();
          i++;
        } else if (!l.trim() && LIST_START.test(lines[i + 1] ?? '') && LIST_START.exec(lines[i + 1])[1].length <= base + 1 && /\d/.test(LIST_START.exec(lines[i + 1])[2]) === ordered) {
          i++; // a loose list: blank lines between items
        } else break;
      }
      out.push({ t: ordered ? 'ol' : 'ul', start: items[0]?.n ?? 1, items: items.map((it) => ({ text: it.text, sub: it.sub.length ? markdownBlocks(dedent(it.sub).join('\n'), depth + 1) : [] })) });
    } else {
      para.push(trimmed);
      i++;
    }
  }
  flush();
  return out;
}

/** Inline pieces of a line: text, `code`, **bold**, *emphasis* and links. */
export function inlineTokens(text) {
  const re = /(`+)([^`]+?)\1|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)|(?<![\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])|(?<![\w/])(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
  const out = [];
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ t: 'text', text: text.slice(last, m.index) });
    if (m[2] !== undefined) out.push({ t: 'code', text: m[2] });
    else if (m[3] !== undefined || m[4] !== undefined) out.push({ t: 'strong', text: m[3] ?? m[4] });
    else if (m[5] !== undefined) out.push({ t: 'link', text: m[5], href: m[6] });
    else if (m[7] !== undefined) out.push({ t: 'em', text: m[7] });
    else out.push({ t: 'link', text: m[8], href: m[8] });
    last = re.lastIndex;
  }
  if (last < text.length) out.push({ t: 'text', text: text.slice(last) });
  return out;
}

// --- drawing ---------------------------------------------------------------------

/** Markdown as elements. */
export function markdown(text) {
  return markdownBlocks(text).map(mdEl);
}

function codeEl({ lang, text }) {
  const copy = h('button.icon-btn.md-copy', { type: 'button', title: tr('Copy'), 'aria-label': tr('Copy'), onclick: () => copyText(text) }, icon('copy'));
  return h('div.md-code', h('div.md-code-head', h('span', lang || ''), copy), h('pre', h('code', text)));
}

function mdEl(n) {
  switch (n.t) {
    case 'h':
      return h(`div.md-h.h${Math.min(n.level, 4)}`, inline(n.text));
    case 'code':
      return codeEl(n);
    case 'pre':
      return h('pre.md-pre', n.text);
    case 'hr':
      return h('hr');
    case 'quote':
      return h('blockquote', n.blocks.map(mdEl));
    case 'table':
      return h(
        'div.md-table',
        h('table', h('thead', h('tr', n.head.map((c) => h('th', inline(c))))), h('tbody', n.rows.map((r) => h('tr', r.map((c) => h('td', inline(c))))))),
      );
    case 'ul':
    case 'ol':
      return h(
        n.t,
        n.t === 'ol' && n.start !== 1 ? { start: n.start } : {},
        n.items.map((it) => h('li', inline(it.text), it.sub.map(mdEl))),
      );
    default:
      return h('p', inline(n.text));
  }
}

export function inline(text) {
  const out = [];
  const lines = String(text).split('\n');
  lines.forEach((line, i) => {
    if (i) out.push(h('br'));
    for (const t of inlineTokens(line)) {
      if (t.t === 'code') out.push(h('code', t.text));
      else if (t.t === 'strong') out.push(h('strong', t.text));
      else if (t.t === 'em') out.push(h('em', t.text));
      else if (t.t === 'link') out.push(h('a', { href: t.href, target: '_blank', rel: 'noopener noreferrer' }, t.text));
      else out.push(t.text);
    }
  });
  return out;
}
