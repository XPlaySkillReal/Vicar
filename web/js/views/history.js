// What was done and said, to look up: every task given through Vicar with its
// answer, the conversation, and what the orchestrator ran (history.js and
// audit.js on the server).

import { h, clear, icon, debounce, clockTime, duration } from '../dom.js';
import { get, del } from '../api.js';
import { findSession, tildify } from '../store.js';
import { markdown } from '../chat-view.js';
import { dialog } from '../dialog.js';
import { toastError } from '../toast.js';
import { tr } from '../i18n.js';

const TABS = [['task', 'Tasks'], ['talk', 'Conversation'], ['audit', 'What Vicar ran']];
const OUTCOMES = [['', 'All'], ['asked', 'You were asked'], ['declined', 'You said no'], ['unanswered', 'No answer in time'], ['refused', 'Not allowed'], ['error', 'Failed']];
const OUTCOME = { ok: 'done', error: 'Failed', declined: 'You said no', refused: 'Not allowed', unanswered: 'No answer in time' };
const TURN = { user: 'you asked for it', event: 'after an event', plan: 'planned', none: 'on its own', maintenance: 'memory review' };
const WHO = { user: 'You', assistant: 'Vicar', event: 'Event' };

export class HistoryView {
  constructor(ctx, tab) {
    this.ctx = ctx;
    this.tab = TABS.some(([id]) => id === tab) ? tab : 'task';
    this.outcome = '';
    this.seg = h('div.segmented');
    this.search = h('input.input', { type: 'search', placeholder: tr('Search'), 'aria-label': tr('Search'), oninput: debounce(() => this.load(), 250) });
    this.pick = h('select.input.hist-pick', { 'aria-label': tr('Outcome'), onchange: () => ((this.outcome = this.pick.value), this.load()) }, OUTCOMES.map(([v, t]) => h('option', { value: v }, tr(t))));
    this.list = h('div.hist-list');
    this.foot = h('div.row.hist-foot');
    this.el = h(
      'section.main',
      { style: { flex: 1, minHeight: 0 } },
      h(
        'header.topbar',
        h('button.icon-btn.menu-btn', { onclick: ctx.toggleDrawer, 'aria-label': tr('Menu') }, icon('menu')),
        h('div.grow', h('h1', tr('History')), h('div.sub', tr('What your agents did, what was said, and what Vicar ran for it.'))),
      ),
      h('div.page', h('div.page-inner', h('div.hist-bar', this.seg, this.search, this.pick), this.list, this.foot)),
    );
    this.show(this.tab);
  }

  destroy() {
    this.turn = -1;
  }

  mounted() {
    if (matchMedia('(pointer: fine)').matches) this.search.focus();
  }

  show(tab) {
    this.tab = tab;
    clear(this.seg, TABS.map(([id, label]) => h('button', { type: 'button', class: id === tab ? 'on' : '', 'aria-pressed': String(id === tab), onclick: () => this.show(id) }, tr(label))));
    this.pick.hidden = tab !== 'audit';
    this.load();
  }

  async load(before = null) {
    const turn = (this.turn = (this.turn ?? 0) + 1);
    const q = new URLSearchParams({ q: this.search.value.trim() });
    if (before) q.set('before', before);
    if (this.tab === 'audit') q.set('outcome', this.outcome);
    else q.set('type', this.tab);
    let res;
    try {
      res = await get(`${this.tab === 'audit' ? '/api/audit' : '/api/history'}?${q}`);
    } catch (err) {
      return void (turn === this.turn && toastError(err));
    }
    if (turn !== this.turn) return;
    const items = res.items.map((x) => (this.tab === 'task' ? this.task(x) : this.tab === 'talk' ? this.talk(x) : this.ran(x)));
    if (before) this.list.append(...items);
    else clear(this.list, items.length ? items : h('p.faint', this.search.value.trim() || this.outcome ? tr('Nothing found.') : tr('Nothing here yet.')));
    clear(
      this.foot,
      res.more ? h('button.btn.small', { type: 'button', onclick: () => this.load(res.items.at(-1).at) }, tr('Show older ones')) : null,
      h('span.grow'),
      this.tab !== 'audit' && this.list.querySelector('.hist') ? h('button.btn.small.ghost', { type: 'button', onclick: () => this.forget() }, icon('trash'), tr('Delete history')) : null,
    );
  }

  task(t) {
    const there = findSession(t.session)?.agent && ['sent', 'working', 'blocked', 'done'].includes(t.state);
    const long = t.text.length > 280 || t.text.split('\n').length > 3;
    return h(
      'article.hist',
      h('div.row', h('strong.grow', t.label ?? t.session), h('span.status-text', { class: t.state === 'done' ? 'done' : '' }, tr(t.state)), h('span.faint', clockTime(t.at))),
      long ? h('details.hist-long', h('summary', t.text.split('\n')[0].slice(0, 280)), h('div.hist-text', t.text)) : h('div.hist-text', t.text),
      t.result ? h('details.task-result', h('summary', tr('Answer')), h('div.task-answer.cv-text', markdown(t.result))) : null,
      h(
        'div.row.faint.hist-meta',
        h('span.grow', [t.machine, tildify(t.cwd), t.endedAt ? tr('took {time}', { time: duration(t.endedAt - t.at) }) : null].filter(Boolean).join(' · ')),
        there ? h('button.btn.small.ghost', { type: 'button', onclick: () => this.ctx.navigate(`#/s/${encodeURIComponent(t.session)}`) }, tr('Open session')) : null,
      ),
    );
  }

  talk(e) {
    return h('article.hist', h('div.row', h('strong.grow', tr(WHO[e.role])), h('span.faint', clockTime(e.at))), e.role === 'assistant' ? h('div.cv-text', markdown(e.text)) : h('div.hist-text', e.text));
  }

  ran(r) {
    const note = [tr(TURN[r.turn] ?? r.turn), r.confirmed === 'yes' ? tr('you agreed') : null].filter(Boolean).join(' · ');
    return h(
      'article.hist',
      h('div.row', h('strong.grow', r.tool.replace(/_/g, ' ')), h('span.status-text', { class: r.outcome === 'ok' ? 'done' : 'blocked' }, tr(OUTCOME[r.outcome] ?? r.outcome)), h('span.faint', clockTime(r.at))),
      r.args && r.args !== '{}' ? h('code.hist-args', r.args) : null,
      r.text ? h('div.hist-text', r.text) : null,
      h('div.faint.hist-meta', note),
    );
  }

  forget() {
    dialog(tr('Delete history?'), h('p', tr('All earlier tasks and conversations are deleted for good. The lists you see elsewhere, Vicar’s memory and the record of what it ran stay.')), {
      submit: tr('Delete'),
      danger: true,
      onSubmit: async () => {
        await del('/api/history');
        this.load();
      },
    });
  }
}
