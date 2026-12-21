// Draws the blocks of chat-parse.js: prompts as bubbles, answers as formatted
// text, tool calls as compact steps with a glimpse of their output.

import { h, icon } from './dom.js';
import { inlineTokens, markdownBlocks } from './chat-parse.js';
import { tr } from './i18n.js';

const TOOL_ICON = { shell: 'terminal', edit: 'edit', search: 'search', read: 'file', web: 'globe', agent: 'conductor', todo: 'check', mcp: 'plug', tool: 'wrench' };
const OUT_LINES = 4;

/** One block as an element. */
export function blockEl(b) {
  switch (b.kind) {
    case 'user':
      return h('div.cv-user', h('div.cv-bubble' + (b.shell ? '.shell' : ''), b.shell ? h('span.cv-bang', '!') : null, inline(b.text)));
    case 'peer':
      return h('div.cv-peer', h('div.cv-peer-head', icon('conductor'), tr('From the session “{name}”', { name: b.from })), h('div', inline(b.text)));
    case 'text':
      return h('div.cv-text', markdown(b.text));
    case 'tool':
      return toolEl(b);
    case 'ask':
      return askEl(b);
    case 'status':
      return h(
        'div.cv-status' + (b.live ? '.live' : ''),
        h('span.cv-status-mark', { 'aria-hidden': 'true' }),
        h('span', b.text),
        b.notes.map((n) => h('span.cv-note', n)),
      );
    case 'divider':
      return h('div.cv-divider', b.text ? h('span', b.text) : null);
    default:
      return h('pre.cv-raw', b.text);
  }
}

const ASK_TITLE = { answered: 'Questions answered', declined: 'Questions declined', open: 'Questions left open', more: 'More questions asked for' };

/** Claude's questions with the answers given. */
function askEl(b) {
  return h(
    `div.cv-ask.${b.state}`,
    h('div.cv-ask-head', icon({ answered: 'check', declined: 'close', open: 'clock' }[b.state] ?? 'plus'), tr(ASK_TITLE[b.state])),
    b.items.length
      ? h(
          'dl.cv-ask-list',
          b.items.map((x) => h('div', h('dt', x.q), x.a ? h('dd', x.a) : null)),
        )
      : null,
    b.note ? h('p.cv-ask-note', b.state === 'open' ? tr('Nobody answered in time, so Claude went on without an answer.') : b.note) : null,
  );
}

function toolEl(b) {
  const lines = b.out ? b.out.split('\n') : [];
  const head =
    b.name || b.arg
      ? h(
          'div.cv-tool-head',
          h('span.cv-tool-icon', icon(TOOL_ICON[b.tool] ?? 'wrench')),
          b.name ? h('span.cv-tool-name', b.name) : null,
          b.arg ? h('code.cv-tool-arg', { title: b.arg }, b.arg) : null,
          b.running ? h('span.cv-tool-running', { 'aria-label': tr('running') }) : null,
        )
      : null;
  let out = null;
  if (lines.length) {
    const pre = h('pre.cv-tool-out' + (b.error ? '.error' : ''), lines.slice(0, OUT_LINES).join('\n'));
    out = h('div.cv-tool-body', pre);
    if (lines.length > OUT_LINES) {
      const more = h(
        'button.cv-more',
        {
          type: 'button',
          onclick: () => {
            const open = more.dataset.open !== '1';
            more.dataset.open = open ? '1' : '';
            pre.textContent = open ? lines.join('\n') : lines.slice(0, OUT_LINES).join('\n');
            more.textContent = open ? tr('Show less') : tr('{n} more lines', { n: lines.length - OUT_LINES });
          },
        },
        tr('{n} more lines', { n: lines.length - OUT_LINES }),
      );
      out.append(more);
    }
  }
  return h('div.cv-tool' + (b.summary ? '.summary' : '') + (head ? '' : '.bare') + (b.error ? '.error' : ''), head, out);
}

/** Markdown (or terminal text, which mostly reads the same) as elements. */
export function markdown(text) {
  return markdownBlocks(text).map(mdEl);
}

function mdEl(n) {
  switch (n.t) {
    case 'h':
      return h(`div.cv-h.h${Math.min(n.level, 4)}`, inline(n.text));
    case 'code':
      return h('pre.cv-code', n.lang ? { dataset: { lang: n.lang } } : {}, n.text);
    case 'pre':
      return h('pre.cv-code.plain', n.text);
    case 'hr':
      return h('hr');
    case 'quote':
      return h('blockquote', n.blocks.map(mdEl));
    case 'table':
      return h(
        'div.cv-table',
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

function inline(text) {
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
