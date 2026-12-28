// Draws the blocks of a thread (blocks.js). ItemList keeps the elements of
// what did not change, so a long conversation stays quick while text streams in.

import { h, clear, icon, clockTime, duration, timeAgo } from '../dom.js';
import { copy } from '../clipboard.js';
import { layout } from '../blocks.js';
import { inline, markdown } from '../markdown.js';
import { tildify } from '../store.js';
import { sentFiles } from './attach.js';
import { askCard, answeredAsk } from './ask-card.js';
import { tokensText } from './parts.js';
import { tr } from '../i18n.js';

const STEP_ICON = { command: 'terminal', edit: 'edit', read: 'file', search: 'search', web: 'globe', skill: 'quill', mcp: 'plug', tool: 'wrench', thinking: 'brain' };
const LIVE_STEPS = 6; // of a running turn; earlier ones on request
const LONG_MESSAGE = 1200;

export class ItemList {
  /**
   * @param {object} o
   * @param {string} o.cwd      paths below it are shown short
   * @param {object} o.act      what buttons do: answer(ask, reply), implement(item, fresh), openAgent(id), openChanges(item), stopRun(id)
   */
  constructor({ cwd = '', act = {} } = {}) {
    this.cwd = cwd;
    this.act = act;
    this.items = new Map();
    this.drawn = new Map(); // block key -> { el, sig }
    this.open = new Map(); // what you folded or unfolded yourself
    this.el = h('div.items');
  }

  reset(items) {
    this.items = new Map(items.map((i) => [i.id, i]));
    this.draw();
  }

  /** Older ones, read later. */
  prepend(items) {
    this.items = new Map([...items.map((i) => [i.id, i]), ...this.items]);
    this.draw();
  }

  put(items) {
    for (const i of items) this.items.set(i.id, i);
    this.soon();
  }

  delta({ id, field, text }) {
    const i = this.items.get(id);
    if (!i) return;
    this.items.set(id, { ...i, [field]: (i[field] ?? '') + text });
    this.soon();
  }

  soon() {
    this.frame ??= requestAnimationFrame(() => {
      this.frame = null;
      this.draw();
    });
  }

  dispose() {
    cancelAnimationFrame(this.frame);
  }

  draw() {
    this.onBefore?.();
    const blocks = layout([...this.items.values()]);
    const kept = new Map();
    let at = this.el.firstChild;
    for (const b of blocks) {
      const items = b.item ? [b.item] : (b.items ?? b.blocks.flatMap((x) => (x.item ? [x.item] : x.items)));
      const old = this.drawn.get(b.key);
      // Items are replaced, never changed: the same objects look the same.
      const same = old && old.state === b.state && old.items.length === items.length && old.items.every((x, i) => x === items[i]);
      const el = same ? old.el : this.block(b);
      if (el !== at) {
        if (old && !same && old.el === at) {
          old.el.replaceWith(el);
        } else this.el.insertBefore(el, at);
      }
      at = el.nextSibling;
      kept.set(b.key, { el, items, state: b.state });
    }
    while (at) {
      const next = at.nextSibling;
      at.remove();
      at = next;
    }
    this.drawn = kept;
    this.onDrawn?.();
  }

  /** A part you can fold, which stays as you left it when it is drawn again. */
  fold(key, cls, head, body, { open = false } = {}) {
    const isOpen = this.open.get(key) ?? open;
    const box = h('div.fold-body');
    const fill = () => box.childNodes.length || clear(box, body());
    if (isOpen) fill();
    return h(
      `details.${cls}`,
      {
        open: isOpen,
        ontoggle: (ev) => {
          if (ev.target !== ev.currentTarget) return;
          if (ev.target.open !== (this.open.get(key) ?? open)) this.open.set(key, ev.target.open);
          if (ev.target.open) fill();
        },
      },
      h('summary', head),
      box,
    );
  }

  short(path) {
    const p = String(path ?? '');
    return this.cwd && p.startsWith(`${this.cwd}/`) ? p.slice(this.cwd.length + 1) : tildify(p);
  }

  block(b) {
    const i = b.item;
    switch (b.type) {
      case 'user':
        return this.user(i);
      case 'text':
        return h(`div.md.answer${i.streaming ? '.streaming' : ''}`, markdown(i.text ?? ''), i.streaming ? null : h('div.answer-acts', copyButton(i.text), h('span.faint', { title: clockTime(i.at) }, timeAgo(i.at))));
      case 'steps':
        return this.steps(b);
      case 'worked':
        return this.worked(b);
      case 'agents':
        return this.agents(b.items);
      case 'ask':
        return i.state === 'open' ? askCard(i, (reply) => this.act.answer?.(i, reply), { short: (p) => this.short(p) }) : answeredAsk(i);
      case 'plan':
        return this.plan(i);
      case 'todos':
        return this.todos(i);
      case 'changes':
        return this.changes(i);
      case 'compaction':
        return h('div.divider', h('span', i.cleared ? tr('Context cleared: the agent starts over here') : i.to ? tr('Context compacted: {from} to {to} tokens', { from: tokensText(i.from), to: tokensText(i.to) }) : tr('Context compacted')));
      case 'notice':
        return h(`div.notice.${i.level}`, icon(i.level === 'info' ? 'clock' : 'alert'), h('div.grow', inline(i.text ?? ''), i.code === 'login' ? h('div.faint', tr('Sign the agent in under Settings → Machines, then send your message again.')) : null));
      default:
        return h('div', i?.text ?? '');
    }
  }

  user(i) {
    const text = i.show ?? i.text ?? '';
    const from = { orchestrator: tr('From the orchestrator'), plan: tr('Planned task'), schedule: tr('Scheduled task'), restart: tr('Vicar went on after a restart'), limit: tr('Went on after the limit reset') }[i.source];
    const body = i.implements ? h('strong', tr('Implement this plan')) : h('div.said', inline(text));
    const long = !i.implements && (text.length > LONG_MESSAGE || text.split('\n').length > 14);
    const bubble = h(`div.bubble${long && !this.open.get(i.id) ? '.cut' : ''}`, i.source === 'restart' || i.source === 'limit' ? null : body);
    const more = long && h('button.link', { type: 'button', onclick: () => (this.open.set(i.id, bubble.classList.contains('cut')), bubble.classList.toggle('cut'), (more.textContent = this.open.get(i.id) ? tr('Show less') : tr('Show all'))) }, this.open.get(i.id) ? tr('Show less') : tr('Show all'));
    if (i.source === 'restart' || i.source === 'limit') return h('div.divider', h('span', from));
    return h('div.me', from ? h('div.me-from', from) : null, sentFiles(i.files), text || i.implements ? bubble : null, more || null, h('div.me-acts', i.steered ? h('span.faint', tr('Sent while it worked')) : null, copyButton(text)));
  }

  steps(b) {
    const { items } = b;
    const all = items.length <= LIVE_STEPS + 1 || this.open.get(b.key);
    const shown = all ? items : items.slice(-LIVE_STEPS);
    const el = h('div.steps', all ? null : h('button.link.steps-more', { type: 'button', onclick: () => (this.open.set(b.key, true), el.replaceWith(this.replace(b, this.steps(b)))) }, tr('{n} earlier steps', { n: items.length - LIVE_STEPS })), shown.map((i) => this.step(i)));
    return el;
  }

  /** The new element of a block takes the place of its old one in the books. */
  replace(b, el) {
    const known = this.drawn.get(b.key);
    if (known) known.el = el;
    return el;
  }

  step(i) {
    const thinking = i.type === 'thinking';
    const running = i.status === 'running' || i.streaming;
    const isPath = ['edit', 'read'].includes(i.kind);
    const label = thinking ? (running ? tr('Thinking…') : tr('Thought about it')) : isPath ? this.short(i.path ?? i.title) : i.title || i.detail || '';
    const head = [
      h('span.step-icon', icon(STEP_ICON[thinking ? 'thinking' : i.kind] ?? 'wrench')),
      h(`span.step-title${isPath || (i.kind === 'command' && i.title === i.detail) ? '.mono' : ''}`, { title: label }, label),
      i.add ? h('span.plus', `+${i.add}`) : null,
      i.del ? h('span.minus', `−${i.del}`) : null,
      i.background ? h('span.tag', tr('in the background')) : null,
      i.status === 'error' ? h('span.tag.bad', tr('failed')) : i.status === 'stopped' ? h('span.tag', tr('stopped')) : null,
      i.action && i.url && running ? h('a.link', { href: i.url, target: '_blank', rel: 'noopener', onclick: (ev) => ev.stopPropagation() }, tr('Open')) : null,
      i.action && running && this.act.stopRun ? h('button.btn.small', { type: 'button', onclick: (ev) => (ev.preventDefault(), this.act.stopRun(i.id)) }, tr('Stop')) : null,
      running ? h('span.spin', { 'aria-label': tr('running') }) : i.ms > 2000 ? h('span.step-time', duration(i.ms)) : null,
    ];
    const cls = `step${i.status === 'error' ? '.failed' : ''}`;
    const has = thinking ? i.text?.trim() : (i.detail && i.detail !== i.title) || i.patch || i.output;
    if (!has) return h(`div.${cls}`, head);
    return this.fold(i.id, cls, [head, icon('chevron')], () =>
      thinking
        ? h('div.md.step-thought', markdown(i.text))
        : [i.detail && (i.detail !== i.title || i.kind === 'command') ? h('pre.out.cmd', i.kind === 'command' ? `$ ${i.detail}` : i.detail) : null, i.patch ? patchEl(i.patch) : null, i.output ? h('pre.out', i.output) : null],
    );
  }

  worked(b) {
    const label = { interrupted: tr('Stopped after {time}', { time: duration(b.ms ?? 0) }), error: tr('Failed after {time}', { time: duration(b.ms ?? 0) }) }[b.state] ?? (b.ms ? tr('Worked for {time}', { time: duration(b.ms) }) : tr('Steps before your message'));
    const steps = b.steps ? tr(b.steps === 1 ? '1 step' : '{n} steps', { n: b.steps }) : null;
    if (!b.blocks.length) return h('div.worked', h('span', label));
    return this.fold(b.key, 'worked', [h('span', label), steps ? h('span.faint', steps) : null, icon('chevron')], () => b.blocks.map((x) => this.block(x)));
  }

  agents(items) {
    const live = items.filter((i) => i.status === 'running').length;
    return h(
      'div.agents-box',
      h('div.agents-head', icon('conductor'), h('strong', live ? tr('Subagents: {n} working', { n: live }) : tr(items.length === 1 ? '1 subagent' : '{n} subagents', { n: items.length }))),
      items.map((i) =>
        h(
          'button.agent-row',
          { type: 'button', onclick: () => this.act.openAgent?.(i.id) },
          i.status === 'running' ? h('span.spin') : h(`span.dot.${i.status === 'done' ? 'done' : i.status === 'error' ? 'error' : 'idle'}`),
          h('span.agent-text', h('span.agent-title', i.title || i.kind || tr('Subagent')), i.status === 'running' ? h('span.agent-last', i.last || tr('Starting…')) : null),
          h('span.agent-meta', [i.kind, i.tokens ? tokensText(i.tokens) : null, i.ms ? duration(i.ms) : null].filter(Boolean).join(' · ')),
          icon('chevron'),
        ),
      ),
    );
  }

  plan(i) {
    const open = i.state === 'open';
    const text = i.text ?? '';
    const cut = text.length > 2200 && !this.open.get(i.id);
    const body = h(`div.md.plan-body${cut ? '.cut' : ''}`, markdown(text));
    const more = cut && h('button.link', { type: 'button', onclick: () => (this.open.set(i.id, true), body.classList.remove('cut'), more.remove()) }, tr('Show the whole plan'));
    const save = () => {
      const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
      h('a', { href: url, download: 'plan.md' }).click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    };
    return h(
      `section.card.plan-card${open ? '' : '.past'}`,
      { 'aria-label': tr('Plan') },
      h('div.card-head', h('span.tag.blue', tr('Plan')), h('span.grow', { class: 'faint' }, open ? '' : i.state === 'implemented' ? tr('Being implemented') : tr('Replaced by a newer one')), h('button.icon-btn', { type: 'button', title: tr('Download'), 'aria-label': tr('Download'), onclick: save }, icon('download')), copyButton(text)),
      body,
      more || null,
      open
        ? h('div.card-acts', h('button.btn.primary', { type: 'button', onclick: (ev) => this.act.implement?.(i, false, ev.currentTarget) }, tr('Implement')), h('button.btn', { type: 'button', onclick: (ev) => this.act.implement?.(i, true, ev.currentTarget) }, tr('Implement in a new thread')), h('span.faint.card-hint', tr('Or say below what should change.')))
        : null,
    );
  }

  todos(i) {
    const done = i.list.filter((t) => t.status === 'done').length;
    return this.fold(i.id, 'todos', [icon('tasks'), h('span', tr('Tasks')), h('span.faint', `${done}/${i.list.length}`), icon('chevron')], () => todoList(i.list), { open: done < i.list.length });
  }

  changes(i) {
    const add = i.files.reduce((n, f) => n + (f.add ?? 0), 0);
    const del = i.files.reduce((n, f) => n + (f.del ?? 0), 0);
    const SHOWN = 6;
    const list = this.open.get(i.id) ? i.files : i.files.slice(0, SHOWN);
    return h(
      'section.card.files-card',
      h('div.card-head', h('strong', tr(i.count === 1 ? '1 file changed' : '{n} files changed', { n: i.count })), h('span.plus', `+${add}`), h('span.minus', `−${del}`), h('span.grow'), h('button.btn.small', { type: 'button', onclick: () => this.act.openChanges?.(i) }, tr('Review'))),
      list.map((f) => h('button.file-row', { type: 'button', onclick: () => this.act.openChanges?.(i, f.path) }, h('span.file-path', f.path), f.add ? h('span.plus', `+${f.add}`) : null, f.del ? h('span.minus', `−${f.del}`) : null)),
      list.length < i.files.length ? h('button.link', { type: 'button', onclick: (ev) => (this.open.set(i.id, true), ev.currentTarget.closest('.files-card').replaceWith(this.replace({ key: i.id }, this.changes(i)))) }, tr('{n} more', { n: i.files.length - list.length })) : null,
    );
  }
}

export const todoList = (list) => h('ul.todo-list', list.map((t) => h(`li.${t.status}`, t.status === 'running' ? h('span.spin') : icon(t.status === 'done' ? 'check' : 'circle'), h('span', t.text))));

export const copyButton = (text) => h('button.icon-btn.copy-btn', { type: 'button', title: tr('Copy'), 'aria-label': tr('Copy'), onclick: () => copy(text) }, icon('copy'));

/** A patch with its added and removed lines in color. */
export function patchEl(patch) {
  return h('div.patch', patch.split('\n').map((l) => h(`div.pl${{ '+': '.add', '-': '.del', '@': '.at' }[l[0]] ?? ''}`, l || ' ')));
}
