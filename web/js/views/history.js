// What was done and said, to look up: every task given through Vicar with its
// answer, the conversation, and what the orchestrator ran (history.js and
// audit.js on the server).

import { h, clear, icon, debounce, duration } from '../dom.js';
import { get, del } from '../api.js';
import { ownZone } from '../clock.js';
import { OUTCOME_ORDER, auditOutcome, taskOutcome } from '../outcomes.js';
import { niceMax } from '../usage-sums.js';
import { findThread, folderName, threadState, tildify } from '../store.js';
import { markdown } from '../markdown.js';
import { dialog } from '../dialog.js';
import { toastError } from '../toast.js';
import { page, topbar } from './parts.js';
import { locale, tr } from '../i18n.js';

const TABS = [['task', 'Tasks'], ['talk', 'Conversation'], ['audit', 'What Vicar ran']];
const TASK_OUTCOMES = [['', 'All'], ['done', 'Done'], ['open', 'Not finished yet'], ['stopped', 'Stopped'], ['failed', 'Failed']];
const OUTCOMES = [['', 'All'], ['asked', 'You were asked'], ['declined', 'You said no'], ['unanswered', 'No answer in time'], ['refused', 'Not allowed'], ['error', 'Failed']];
const OUTCOME = { ok: 'done', error: 'Failed', declined: 'You said no', refused: 'Not allowed', unanswered: 'No answer in time' };
// What the chart calls its groups, per tab. The conversation has only one.
const GROUPS = { task: { done: 'Done', open: 'Not finished yet', stopped: 'Stopped', failed: 'Failed' }, talk: { done: 'Messages' }, audit: { done: 'Done', stopped: 'Not run', failed: 'Failed' } };
const GROUP_ICON = { done: 'check', open: 'clock', stopped: 'stop', failed: 'close' };
const TURN = { user: 'you asked for it', event: 'after an event', plan: 'planned', none: 'on its own', maintenance: 'memory review' };
const WHO = { user: 'You', assistant: 'Vicar', event: 'Event' };

/** The local midnight `n` days after `ms`. */
const midnight = (ms, n = 0) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime();
};
/** "2026-03-01", as the server names a local day. */
const dayKey = (ms) => {
  const d = new Date(ms);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
};
const dayText = (ms) => {
  const ago = Math.round((midnight(Date.now()) - midnight(ms)) / 86_400_000);
  if (ago < 2) return tr(ago < 1 ? 'Today' : 'Yesterday');
  const year = new Date(ms).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' };
  return new Date(ms).toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long', ...year });
};
const clock = (ms) => new Date(ms).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });

export class HistoryView {
  constructor(ctx, tab) {
    this.ctx = ctx;
    this.tab = TABS.some(([id]) => id === tab) ? tab : 'task';
    this.outcome = '';
    this.day = null; // the midnight of the one day that is shown
    this.days = matchMedia('(max-width: 760px)').matches ? 14 : 30; // a column stays wide enough to tap
    this.seg = h('div.segmented');
    this.search = h('input.input', { type: 'search', placeholder: tr('Search'), 'aria-label': tr('Search'), oninput: debounce(() => this.load(), 250) });
    this.pick = h('select.input.hist-pick', { 'aria-label': tr('Outcome'), onchange: () => ((this.outcome = this.pick.value), this.load()) });
    this.chart = h('div');
    this.only = h('div.hist-only', { hidden: true });
    this.list = h('div.hist-list');
    this.foot = h('div.row.hist-foot');
    this.el = page(topbar(ctx, tr('History')), h('div.hist-bar', this.seg, this.search, this.pick), this.chart, this.only, this.list, this.foot);
    this.show(this.tab);
  }

  destroy() {
    this.turn = -1;
    this.dead = true;
  }

  mounted() {
    if (matchMedia('(pointer: fine)').matches) this.search.focus();
  }

  show(tab) {
    this.tab = tab;
    this.outcome = '';
    this.day = null;
    clear(this.seg, TABS.map(([id, label]) => h('button', { type: 'button', class: id === tab ? 'on' : '', 'aria-pressed': String(id === tab), onclick: () => this.show(id) }, tr(label))));
    clear(this.pick, (tab === 'task' ? TASK_OUTCOMES : OUTCOMES).map(([v, t]) => h('option', { value: v }, tr(t))));
    this.pick.hidden = tab === 'talk';
    this.load();
  }

  /** The list, or with `before` its next page. The chart follows what is searched for. */
  async load(before = null) {
    if (this.dead) return;
    const turn = (this.turn = (this.turn ?? 0) + 1);
    const q = new URLSearchParams({ q: this.search.value.trim(), type: this.tab, outcome: this.outcome });
    if (!before) this.loadChart(turn, new URLSearchParams(q));
    if (this.day) q.set('since', this.day);
    if (before ?? this.day) q.set('before', before ?? midnight(this.day, 1));
    let res;
    try {
      res = await get(`${this.tab === 'audit' ? '/api/audit' : '/api/history'}?${q}`);
    } catch (err) {
      return void (turn === this.turn && toastError(err));
    }
    if (turn !== this.turn) return;
    this.showDay();
    if (!before) {
      clear(this.list);
      this.group = null;
    }
    for (const x of res.items) {
      const day = dayKey(x.at);
      if (this.group?.day !== day) {
        this.group = { day, el: h('div.hist-items') };
        this.list.append(h('section.hist-day', h('h2', dayText(x.at)), this.group.el));
      }
      this.group.el.append(this.tab === 'task' ? this.task(x) : this.tab === 'talk' ? this.talk(x) : this.ran(x));
    }
    if (!this.group) clear(this.list, h('p.empty', this.search.value.trim() || this.outcome || this.day ? tr('Nothing found.') : tr('Nothing here yet.')));
    clear(
      this.foot,
      res.more ? h('button.btn.small', { type: 'button', onclick: () => this.load(res.items.at(-1).at) }, tr('Show older ones')) : null,
      h('span.grow'),
      this.tab !== 'audit' && this.list.querySelector('.hist') ? h('button.btn.small.ghost', { type: 'button', onclick: () => this.forget() }, icon('trash'), tr('Delete history')) : null,
    );
  }

  /** Which day is shown, with the way back to all. */
  showDay() {
    this.only.hidden = !this.day;
    clear(this.only, this.day ? [h('span', tr('Only {day}', { day: dayText(this.day) })), h('button.btn.small.ghost', { type: 'button', onclick: () => this.pickDay(this.day) }, icon('close'), tr('Show all days'))] : null);
    for (const col of this.chart.querySelectorAll('.col')) {
      const on = col.dataset.day === String(this.day);
      col.classList.toggle('on', on);
      col.setAttribute('aria-pressed', String(on));
    }
  }

  pickDay(start) {
    this.day = this.day === start ? null : start;
    this.load();
  }

  async loadChart(turn, q) {
    const first = midnight(Date.now(), 1 - this.days);
    q.set('since', first);
    q.set('zone', ownZone());
    let res;
    try {
      res = await get(`/api/history/days?${q}`);
    } catch {
      res = { days: [] }; // the list says what is wrong
    }
    if (turn !== this.turn) return;
    clear(this.chart, res.days.length ? this.drawChart(res.days, first) : null);
    this.showDay();
  }

  /** How many a day, and how they came out. A click on a day shows only that one. */
  drawChart(rows, first) {
    const names = GROUPS[this.tab];
    const sum = (d) => OUTCOME_ORDER.reduce((n, k) => n + (d?.[k] ?? 0), 0);
    const days = Array.from({ length: this.days }, (_, i) => {
      const start = midnight(first, i);
      return { start, row: rows.find((r) => r.day === dayKey(start)) };
    });
    const total = Object.fromEntries(OUTCOME_ORDER.map((k) => [k, rows.reduce((n, r) => n + r[k], 0)]));
    const all = sum(total);
    const ms = rows.reduce((n, r) => n + r.ms, 0);
    const most = niceMax(Math.max(...rows.map(sum)));
    const top = { 1: 2, 5: 6 }[most] ?? most; // half of it is a whole number too
    const count = (n) => n.toLocaleString(locale());
    const short = (at) => new Date(at).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' });
    const groups = OUTCOME_ORDER.filter((k) => total[k]);
    const color = (k) => (this.tab === 'talk' ? 'one' : k); // messages have no outcome
    const label = tr({ task: 'Tasks', talk: 'Messages', audit: 'Steps' }[this.tab]);
    const tip = h('div.chart-tip', { hidden: true });
    const showTip = (d, col) => {
      clear(tip, h('strong', `${count(sum(d.row))} ${label}`), h('span.faint', short(d.start)), groups.length > 1 ? groups.filter((k) => d.row?.[k]).map((k) => h('span.tip-line', h(`i.key.o-${k}`), tr(names[k]), h('b', count(d.row[k])))) : null);
      tip.hidden = false;
      const x = col.offsetLeft + col.offsetWidth / 2;
      tip.style.left = `${Math.max(tip.offsetWidth / 2, Math.min(x, plot.offsetWidth - tip.offsetWidth / 2))}px`;
    };
    const plot = h(
      'div.chart-plot',
      { onpointerleave: () => (tip.hidden = true) },
      [1, 0.5].map((f) => h('div.grid-line', { style: { bottom: `${f * 100}%` } }, h('span', count(top * f)))),
      h(
        'div.cols',
        days.map((d) => {
          const n = sum(d.row);
          const parts = groups.filter((k) => d.row?.[k]);
          const col = h(
            'button.col',
            {
              type: 'button',
              disabled: !n,
              dataset: { day: d.start },
              'aria-pressed': 'false',
              'aria-label': `${short(d.start)}: ${parts.map((k) => `${count(d.row[k])} ${tr(names[k])}`).join(', ') || 0}`,
              onclick: () => this.pickDay(d.start),
              onpointerenter: () => showTip(d, col),
              onfocus: () => showTip(d, col),
              onblur: () => (tip.hidden = true),
            },
            h('span.stack', { style: { height: `${(n / top) * 100}%` } }, parts.map((k) => h(`span.seg.o-${color(k)}`, { style: { flexGrow: d.row[k] / n } }))),
          );
          return col;
        }),
      ),
      tip,
    );
    const at = [0, Math.floor((days.length - 1) / 2), days.length - 1];
    return h(
      'figure.card.chart.hist-chart',
      h(
        'figcaption',
        h('div.hist-sum', h('span', h('b', count(all)), ` ${label}`), this.tab === 'task' && ms ? h('span', h('b', duration(ms)), ` ${tr('of work')}`) : null, h('span.faint', tr('Last {n} days', { n: this.days }))),
        groups.length > 1 ? h('span.legend', groups.map((k) => h('span', h(`i.key.o-${k}`), `${tr(names[k])} ${count(total[k])}`))) : null,
      ),
      plot,
      h('div.chart-days', at.map((i) => h('span', new Date(days[i].start).toLocaleDateString(locale(), { day: 'numeric', month: 'short' })))),
    );
  }

  /** One entry on the line of its day: when, how it came out, and what it was. */
  entry(at, group, state, ...body) {
    return h('article.hist', h('time.hist-time', { dateTime: new Date(at).toISOString() }, clock(at)), h('span.hist-mark', { class: group, title: state }, icon(GROUP_ICON[group] ?? group), h('span.sr-only', state)), h('div.hist-body', body));
  }

  task(t) {
    const there = findThread(t.session);
    const group = taskOutcome(t);
    const working = group === 'open' && there && threadState(there) === 'working';
    const text = t.text.trim();
    const [line] = text.split('\n');
    const long = text.length > 200 || text !== line;
    const word = working ? tr('working') : group === 'open' ? tr('Not finished yet') : tr(t.state);
    return this.entry(
      t.at,
      group,
      word,
      long ? h('details.hist-long', h('summary.hist-title', line.length > 200 ? `${line.slice(0, 200)}…` : line), h('div.hist-text', text)) : h('div.hist-title', text),
      h(
        'div.hist-meta',
        group === 'done' ? null : h('span.hist-word', { class: group }, word),
        there ? h('button.link', { type: 'button', title: tr('Open thread'), onclick: () => this.ctx.navigate(`#/t/${encodeURIComponent(t.session)}`) }, t.label ?? tr('Open thread')) : t.label ? h('span', t.label) : null,
        t.cwd ? h('span', { title: tildify(t.cwd) }, icon('folder'), folderName(t.cwd)) : null,
        t.machine ? h('span', icon('server'), t.machine) : null,
        t.endedAt ? h('span', { title: tr('took {time}', { time: duration(t.endedAt - t.at) }) }, icon('clock'), duration(t.endedAt - t.at)) : null,
      ),
      t.result ? h('details.hist-answer', h('summary', h('b', tr('Answer')), h('span', t.result.trim().split('\n')[0].replace(/[*`#]/g, ''))), h('div.md', markdown(t.result))) : null,
    );
  }

  talk(e) {
    const mark = { user: 'mic', assistant: 'overview', event: 'info' }[e.role];
    return this.entry(e.at, mark, tr(WHO[e.role]), h('div.hist-who', tr(WHO[e.role])), e.role === 'assistant' ? h('div.md', markdown(e.text)) : h('div.hist-text', e.text));
  }

  ran(r) {
    const group = auditOutcome(r);
    const word = tr(OUTCOME[r.outcome] ?? r.outcome);
    let args = null;
    try {
      args = Object.entries(JSON.parse(r.args));
    } catch {
      /* cut short, or left out */
    }
    const name = r.tool.replace(/_/g, ' ');
    return this.entry(
      r.at,
      group,
      word,
      h('div.hist-title', name[0].toUpperCase() + name.slice(1)),
      args ? (args.length ? h('dl.hist-args', args.map(([k, v]) => [h('dt', k.replace(/_/g, ' ')), h('dd', typeof v === 'string' ? v : JSON.stringify(v))])) : null) : r.args ? h('code.hist-args', r.args) : null,
      r.text ? h('div.hist-text', r.text) : null,
      h('div.hist-meta', group === 'done' ? null : h('span.hist-word', { class: group }, word), h('span', tr(TURN[r.turn] ?? r.turn)), r.confirmed === 'yes' ? h('span', icon('check'), tr('you agreed')) : null),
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
