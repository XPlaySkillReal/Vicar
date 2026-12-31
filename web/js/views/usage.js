// The usage page: how much is used of the accounts' limits (limit-cards.js), or
// what the agents' turns took per day, model and project (src/fleet/usage.js).

import { h, clear, icon } from '../dom.js';
import { get, post } from '../api.js';
import { agentName, folderName, on, projectOf, set, state } from '../store.js';
import { toastError } from '../toast.js';
import { niceMax, perDay, sumBy } from '../usage-sums.js';
import { RANGES, TABS, usagePrefs } from '../usage-prefs.js';
import { LimitCards } from './limit-cards.js';
import { agentBadge, page, tokensText, topbar } from './parts.js';
import { locale, tr } from '../i18n.js';

const ORDER = ['claude', 'codex', 'agy', 'opencode']; // an agent keeps its color
const KEYS = { c: 'cost', t: 'tokens', l: 'limits' };
const AUTO_MS = 5 * 60_000; // opening the page reads the limits again at most this often
const RETRY_MS = [2000, 60_000]; // after a read that got lost; each time twice as long, up to a minute
const VALUE = { cost: 'Cost', tokens: 'Tokens', turns: 'Turns' };

const show = (measure, n) => (measure === 'cost' ? n.toLocaleString(locale(), { style: 'currency', currency: 'USD', maximumFractionDigits: n >= 100 ? 0 : 2 }) : measure === 'tokens' ? tokensText(n) : n.toLocaleString(locale()));

let readLimits = { at: 0, of: '' }; // when, and of which machines

export class UsageView {
  constructor(ctx) {
    Object.assign(this, usagePrefs());
    this.rows = null;
    this.cards = new LimitCards();
    this.tools = h('div.usage-tools');
    this.body = h('div');
    this.el = page(topbar(ctx, tr('Usage'), h('span.grow'), this.tools), this.body);
    this.el.querySelector('.page-inner').classList.add('wide');
    this.offs = [on('usage', () => this.tab === 'limits' && this.cards.render()), on('fleet', () => this.autoRead())];
    this.onKey = (ev) => {
      const tab = KEYS[ev.key];
      if (!tab || ev.ctrlKey || ev.metaKey || ev.altKey || ev.repeat || ev.target.closest?.('input, textarea, select, [contenteditable]') || document.querySelector('.modal-backdrop')) return;
      ev.preventDefault();
      this.show({ tab });
    };
    window.addEventListener('keydown', this.onKey);
    this.show({});
  }

  destroy() {
    this.dead = true;
    this.cards.close();
    this.offs.forEach((off) => off());
    window.removeEventListener('keydown', this.onKey);
  }

  show(change) {
    Object.assign(this, usagePrefs(change));
    this.renderTools();
    this.render();
    if (this.tab === 'limits') this.autoRead();
    else if (!this.rows && !this.loading) this.load();
  }

  async load() {
    this.loading = true;
    try {
      const { rows } = await get(`/api/usage?days=${Math.max(...RANGES)}&offset=${new Date().getTimezoneOffset()}`);
      this.rows = rows;
    } catch (err) {
      this.rows ??= [];
      toastError(err);
    }
    this.loading = false;
    if (!this.dead) this.render();
  }

  /** The limits, when the page opens or a machine has come online; not again within five minutes. */
  autoRead() {
    if (this.tab !== 'limits') return;
    const of = state.fleet.tree.filter((m) => m.status === 'online').map((m) => m.id).sort().join('\n');
    if (!of || (of === readLimits.of && Date.now() - readLimits.at < AUTO_MS)) return;
    readLimits = { at: Date.now(), of };
    this.readLimits(true).catch(() => {
      readLimits.at = 0;
      this.wait = Math.min(this.wait ? this.wait * 2 : RETRY_MS[0], RETRY_MS[1]);
      setTimeout(() => this.dead || this.autoRead(), this.wait);
    });
  }

  async readLimits(auto) {
    const { limits } = await post('/api/usage/limits', { auto });
    this.wait = 0; // the next one that gets lost is tried again soon
    set('usage', limits);
  }

  async refresh() {
    if (this.refreshing) return;
    this.refreshing = true;
    this.renderTools();
    await (this.tab === 'limits' ? this.readLimits(false).catch(toastError) : this.load());
    this.refreshing = false;
    if (!this.dead) this.renderTools();
  }

  /** What is shown and of which time: buttons, on a narrow page lists. */
  renderTools() {
    const pick = (label, list, now, name, change) => [
      h('div.segmented', { role: 'group', 'aria-label': label }, list.map((v) => h('button', { type: 'button', class: v === now ? 'on' : '', 'aria-pressed': String(v === now), onclick: () => this.show(change(v)) }, name(v)))),
      h('select.usage-pick', { 'aria-label': label, onchange: (ev) => this.show(change(list[ev.target.selectedIndex])) }, list.map((v) => h('option', { selected: v === now }, name(v)))),
    ];
    const label = tr(this.tab === 'limits' ? 'Refresh limits' : 'Refresh usage');
    clear(
      this.tools,
      // Limits are always those of now. The time comes first, so the rest stays where it is without it.
      this.tab === 'limits' ? null : pick(tr('Period'), RANGES, this.days, (n) => tr('Last {n} days', { n }), (days) => ({ days })),
      pick(tr('Show'), Object.keys(TABS), this.tab, (t) => tr(TABS[t]), (tab) => ({ tab })),
      h(`button.icon-btn${this.refreshing ? '.turning' : ''}`, { type: 'button', title: label, 'aria-label': label, 'aria-busy': String(Boolean(this.refreshing)), disabled: this.refreshing, onclick: () => this.refresh() }, icon('refresh')),
    );
  }

  render() {
    this.cards.close();
    if (this.tab === 'limits') {
      this.cards.render();
      return void clear(this.body, this.cards.el);
    }
    if (!this.rows) return void clear(this.body, h('p.faint', tr('Loading…')));
    this.measure = this.tab;
    const since = new Date(Date.now() - (this.days - 1) * 86_400_000);
    const first = [since.getFullYear(), since.getMonth() + 1, since.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
    const rows = this.rows.filter((r) => r.day >= first);
    const total = (m) => sumBy(rows, () => 'all', m)[0]?.total ?? 0;
    clear(
      this.body,
      h('div.figures', Object.keys(VALUE).map((m) => h('div', h('b', show(m, total(m))), h('span', m === 'cost' ? tr('at API prices, estimated') : tr(VALUE[m]))))),
      rows.length ? this.chart(rows) : h('p.faint', tr('Nothing used in this time.')),
      rows.length ? h('div.usage-tables', this.table(tr('By model'), rows, (r) => `${r.agent}\n${r.model || ''}`, (key) => [agentBadge(key.split('\n')[0]), key.split('\n')[1] || agentName(key.split('\n')[0])]), this.table(tr('By project'), rows, projectOf, (cwd) => h('span', { title: cwd }, folderName(cwd)))) : null,
      h('p.faint.usage-note', tr('A subscription is not charged these amounts. They show what the same work would cost at API prices.'), rows.some((r) => r.unpriced) ? ` ${tr('Some turns have no known price and are missing in the cost.')}` : ''),
    );
  }

  chart(rows) {
    const days = perDay(rows, this.days, this.measure);
    const agents = ORDER.filter((a) => rows.some((r) => r.agent === a));
    const top = niceMax(Math.max(...days.map((d) => d.total)));
    const label = (day) => new Date(`${day}T12:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'short' });
    const tip = h('div.chart-tip', { hidden: true });
    const showTip = (d, col) => {
      clear(tip, h('strong', show(this.measure, d.total)), h('span.faint', label(d.day)), agents.length > 1 ? agents.filter((a) => d.parts[a]).map((a) => h('span.tip-line', h(`i.key.s-${a}`), agentName(a), h('b', show(this.measure, d.parts[a])))) : null);
      tip.hidden = false;
      const x = col.offsetLeft + col.offsetWidth / 2;
      tip.style.left = `${Math.max(tip.offsetWidth / 2, Math.min(x, plot.offsetWidth - tip.offsetWidth / 2))}px`;
    };
    const plot = h(
      'div.chart-plot',
      { onpointerleave: () => (tip.hidden = true) },
      [1, 0.5].map((f) => h('div.grid-line', { style: { bottom: `${f * 100}%` } }, h('span', show(this.measure, top * f)))),
      h(
        'div.cols',
        days.map((d) => {
          const col = h(
            'button.col',
            { type: 'button', 'aria-label': `${label(d.day)}: ${show(this.measure, d.total)}`, onpointerenter: () => showTip(d, col), onfocus: () => showTip(d, col), onblur: () => (tip.hidden = true) },
            h('span.stack', { style: { height: `${(d.total / top) * 100}%` } }, agents.filter((a) => d.parts[a]).map((a) => h(`span.seg.s-${a}`, { style: { flexGrow: d.parts[a] / d.total } }))),
          );
          return col;
        }),
      ),
      tip,
    );
    const at = [0, Math.floor((days.length - 1) / 2), days.length - 1];
    return h('figure.card.chart', h('figcaption', h('strong', `${tr(VALUE[this.measure])} ${tr('per day')}`), agents.length > 1 ? h('span.legend', agents.map((a) => h('span', h(`i.key.s-${a}`), agentName(a)))) : null), plot, h('div.chart-days', at.map((i) => h('span', label(days[i].day)))));
  }

  table(title, rows, of, name) {
    const groups = sumBy(rows, of, this.measure);
    const most = groups[0]?.total || 1;
    const all = groups.reduce((n, g) => n + g.total, 0) || 1;
    return h(
      'section',
      h('h3', title),
      h('table.usage-table', h('tbody', groups.slice(0, 12).map((g) => h('tr', h('td', h('span.row-name', name(g.key))), h('td.bar-cell', h('span.bar', { style: { width: `${(g.total / most) * 100}%` } })), h('td.num', show(this.measure, g.total)), h('td.num.faint', `${Math.round((g.total / all) * 100)} %`))))),
    );
  }
}
