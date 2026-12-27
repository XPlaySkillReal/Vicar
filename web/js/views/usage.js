// The usage page: how much of each account's limits is used, and what the
// agents' turns took per day, model and project (src/fleet/usage.js).

import { h, clear, icon, timeAgo } from '../dom.js';
import { get, post } from '../api.js';
import { limitName } from '../limits.js';
import { agentName, folderName, on, state } from '../store.js';
import { toastError } from '../toast.js';
import { niceMax, perDay, sumBy } from '../usage-sums.js';
import { agentBadge, meter, page, tokensText, topbar } from './parts.js';
import { locale, tr } from '../i18n.js';

const RANGES = [7, 30, 90];
const ORDER = ['claude', 'codex', 'agy', 'opencode']; // an agent keeps its color
const VALUE = { cost: 'Cost', tokens: 'Tokens', turns: 'Turns' };

/** The limits of an agent's account there, with names, soonest reset first. */
export function limitsOf(machineId, agent) {
  const a = state.usage.find((x) => x.machineId === machineId && x.agent === agent);
  return (a?.limits ?? []).filter((l) => l.resetsAt > Date.now()).map((l) => ({ ...l, name: limitName(l.id) })).sort((x, y) => x.resetsAt - y.resetsAt);
}

function resetText(at) {
  const min = Math.max(1, Math.round((at - Date.now()) / 60_000));
  const hours = Math.floor(min / 60);
  const span = hours >= 24 ? tr('{d} d {h} h', { d: Math.floor(hours / 24), h: hours % 24 }) : hours ? tr('{h} h {m} min', { h: hours, m: min % 60 }) : tr('{m} min', { m: min });
  return tr('resets in {span}', { span });
}

const show = (measure, n) => (measure === 'cost' ? n.toLocaleString(locale(), { style: 'currency', currency: 'USD', maximumFractionDigits: n >= 100 ? 0 : 2 }) : measure === 'tokens' ? tokensText(n) : n.toLocaleString(locale()));

export class UsageView {
  constructor(ctx) {
    this.days = 30;
    this.measure = 'cost';
    this.rows = null;
    this.limits = h('div.limit-cards');
    this.body = h('div');
    this.refreshBtn = h('button.btn.small.ghost', { type: 'button', onclick: () => this.refresh() }, icon('refresh'), tr('Refresh'));
    this.el = page(topbar(ctx, tr('Usage'), h('span.grow'), this.refreshBtn), h('section', h('h2', tr('Limits')), this.limits), this.body);
    this.off = on('usage', () => this.renderLimits());
    this.renderLimits();
    this.load();
  }

  destroy() {
    this.dead = true;
    this.off();
  }

  async load() {
    try {
      const { rows } = await get(`/api/usage?days=${Math.max(...RANGES)}&offset=${new Date().getTimezoneOffset()}`);
      this.rows = rows;
    } catch (err) {
      this.rows = [];
      toastError(err);
    }
    if (!this.dead) this.render();
  }

  async refresh() {
    this.refreshBtn.disabled = true;
    await Promise.all([this.load(), post('/api/usage/limits').then((r) => (state.usage = r.limits)).catch(toastError)]);
    this.refreshBtn.disabled = false;
    if (!this.dead) this.renderLimits();
  }

  renderLimits() {
    const many = state.fleet.tree.length > 1;
    clear(
      this.limits,
      state.usage.length
        ? state.usage.map((a) => {
            const limits = limitsOf(a.machineId, a.agent);
            return h(
              'article.card.limit-card',
              h('div.card-head', agentBadge(a.agent), h('strong', agentName(a.agent)), a.plan ? h('span.tag', a.plan) : null, h('span.grow'), h('span.faint', [many ? a.machine : null, a.at ? timeAgo(a.at) : null].filter(Boolean).join(' · '))),
              limits.map((l) => h('div.limit-line', h('span', l.name), meter(l.used / 100, l.name), h('span.num', `${Math.round(l.used)} %`), h('span.faint', resetText(l.resetsAt)))),
              limits.length ? null : h('p.faint', a.error || tr('This account reports no limits.')),
            );
          })
        : h('p.faint', tr('No limits known yet. They appear once an agent has worked, or with “Refresh”.')),
    );
  }

  render() {
    const since = new Date(Date.now() - (this.days - 1) * 86_400_000);
    const first = [since.getFullYear(), since.getMonth() + 1, since.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
    const rows = this.rows.filter((r) => r.day >= first);
    const seg = (list, now, label, pick) => h('div.segmented', list.map((v) => h('button', { type: 'button', class: v === now ? 'on' : '', 'aria-pressed': String(v === now), onclick: () => (pick(v), this.render()) }, label(v))));
    const total = (m) => sumBy(rows, () => 'all', m)[0]?.total ?? 0;
    clear(
      this.body,
      h('div.usage-bar', h('h2.grow', tr('What was used')), seg(Object.keys(VALUE), this.measure, (m) => tr(VALUE[m]), (m) => (this.measure = m)), seg(RANGES, this.days, (n) => tr('Last {n} days', { n }), (n) => (this.days = n))),
      h('div.figures', Object.keys(VALUE).map((m) => h('div', h('b', show(m, total(m))), h('span', m === 'cost' ? tr('at API prices, estimated') : tr(VALUE[m]))))),
      rows.length ? this.chart(rows) : h('p.faint', tr('Nothing used in this time.')),
      rows.length ? h('div.usage-tables', this.table(tr('By model'), rows, (r) => `${r.agent}\n${r.model || ''}`, (key) => [agentBadge(key.split('\n')[0]), key.split('\n')[1] || agentName(key.split('\n')[0])]), this.table(tr('By project'), rows, (r) => r.cwd, (cwd) => h('span', { title: cwd }, folderName(cwd)))) : null,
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
