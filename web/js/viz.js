// The drawn parts of Memory and the Souffleur: split bars, days, ranked bars
// and the map of linked notes. Styles: css/viz.css. Every value a tip shows is
// also written on the page or in the mark's label.

import { h, clear } from './dom.js';
import { niceMax, perDay } from './usage-sums.js';
import { dayOf, placeNodes } from './overview-sums.js';
import { locale, tr } from './i18n.js';

const num = (n) => n.toLocaleString(locale());

export function dayLabel(ts) {
  const ago = Math.round((new Date(`${dayOf(Date.now())}T12:00`) - new Date(`${dayOf(ts)}T12:00`)) / 86_400_000);
  return ago === 0 ? tr('Today') : ago === 1 ? tr('Yesterday') : new Date(ts).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'long' });
}

/** A tip above whatever is pointed at or focused inside `box`. */
function tipFor(box) {
  const tip = h('div.chart-tip.v-tip', { hidden: true, 'aria-hidden': 'true' });
  const hide = () => (tip.hidden = true);
  const show = (el, ...content) => {
    clear(tip, content);
    tip.hidden = false;
    const at = el.getBoundingClientRect();
    const in_ = box.getBoundingClientRect();
    const half = tip.offsetWidth / 2;
    tip.style.left = `${Math.max(half, Math.min(at.left - in_.left + at.width / 2, in_.width - half))}px`;
    tip.style.bottom = `${in_.bottom - at.top + 6}px`;
  };
  return { tip, on: (...content) => ({ onpointerenter: (ev) => show(ev.currentTarget, content), onfocus: (ev) => show(ev.currentTarget, content), onpointerleave: hide, onblur: hide }) };
}

/**
 * One whole in parts: [{ size, color, title, note, onclick }]. With `max` the
 * rest of the track stays empty.
 */
export function splitBar(parts, { max, label } = {}) {
  const total = parts.reduce((n, p) => n + p.size, 0);
  const box = h('div.v-split', { role: 'group', 'aria-label': label });
  const { tip, on } = tipFor(box);
  box.append(
    ...parts.filter((p) => p.size).map((p) => h(p.onclick ? 'button' : 'span', { ...(p.onclick ? { type: 'button', onclick: p.onclick } : {}), class: `v-part ${p.color}`, 'aria-label': [p.title, p.note].filter(Boolean).join(', '), style: { flexGrow: String(p.size) }, ...on(h('strong', p.title), p.note ? h('span.faint', p.note) : null) })),
    ...(max > total ? [h('span.v-rest', { style: { flexGrow: String(max - total) } })] : []),
    tip,
  );
  return box;
}

/** Names of the colors, with their counts; with `pick` they filter. */
export function legend(entries, { pick, picked } = {}) {
  return h(
    'div.v-legend',
    { role: pick ? 'group' : null, 'aria-label': pick ? tr('Show only') : null },
    entries.map((e) => {
      const inner = [h(`i.key.${e.color}`), e.label, h('b', num(e.n))];
      return pick ? h('button', { type: 'button', 'aria-pressed': String(picked === e.key), disabled: !e.n, onclick: () => pick(picked === e.key ? null : e.key) }, inner) : h('span', inner);
    }),
  );
}

/** Columns per day. `events`: [{ ts, key }], `series`: [{ key, label, color }]. */
export function dayChart(title, events, series, days) {
  const list = perDay(events.map((e) => ({ day: dayOf(e.ts), agent: e.key, turns: 1 })), days, 'turns');
  const top = Math.max(2, niceMax(Math.max(...list.map((d) => d.total))));
  const label = (day) => new Date(`${day}T12:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'short' });
  const plot = h('div.chart-plot.v-days');
  const { tip, on } = tipFor(plot);
  plot.append(
    ...[1, 0.5].map((f) => h('div.grid-line', { style: { bottom: `${f * 100}%` } }, Number.isInteger(top * f) ? h('span', num(top * f)) : null)),
    h(
      'div.cols',
      list.map((d) => {
        const parts = series.filter((s) => d.parts[s.key]);
        return h(
          'button.col',
          { type: 'button', 'aria-label': `${label(d.day)}: ${parts.map((s) => `${s.label} ${d.parts[s.key]}`).join(', ') || '0'}`, ...on(h('strong', label(d.day)), parts.length ? parts.map((s) => h('span.tip-line', h(`i.key.${s.color}`), s.label, h('b', num(d.parts[s.key])))) : h('span.faint', tr('Nothing'))) },
          h('span.stack', { style: { height: `${(d.total / top) * 100}%` } }, parts.map((s) => h(`span.seg.${s.color}`, { style: { flexGrow: d.parts[s.key] } }))),
        );
      }),
    ),
    tip,
  );
  const total = (key) => list.reduce((n, d) => n + (d.parts[key] ?? 0), 0);
  return h('figure.v-chart', h('figcaption', h('h2', title), legend(series.map((s) => ({ ...s, n: total(s.key) })))), plot, h('div.chart-days', [0, Math.floor((days - 1) / 2), days - 1].map((i) => h('span', label(list[i].day)))));
}

/** Ranked rows with a bar: [{ name, n, color, after }]. */
export function rankBars(rows, max = Math.max(1, ...rows.map((r) => r.n))) {
  return h('ul.v-rank', rows.map((r) => h('li', h('span.v-rank-name', { title: typeof r.name === 'string' ? r.name : null }, r.name), h('span.v-rank-bar', h(`span.${r.color ?? 'c-1'}`, { style: { width: `${(r.n / max) * 100}%` } })), h('b', num(r.n)), r.after ?? null)));
}

/** So many of these: a small square each, the counted ones filled. */
export const pips = (list, label) => h('span.v-pips', { role: 'img', 'aria-label': label }, list.map((x) => h('i', { class: x.on ? 'on' : '', title: x.title })));

// --- the map of linked notes ----------------------------------------------------

function svg(tag, attrs, ...children) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) el.setAttribute(k, v);
  }
  el.append(...children.flat());
  return el;
}

const short = (t) => (t.length > 22 ? `${t.slice(0, 21)}…` : t);

/** `open(node)` on a click. Drawn again when its width changes. */
export function linkMapEl(map, open) {
  const box = h('div.v-map');
  const near = map.nodes.map((_, i) => new Set([i, ...map.edges.filter((e) => e.includes(i)).flat()]));
  // With many notes only the best linked ones keep their name; the others show it when pointed at.
  const draw = (width) => {
    const named = width < 600 ? 14 : 36;
    const height = Math.round(Math.max(220, Math.min(460, 150 + map.nodes.length * (width < 600 ? 22 : 13))));
    const at = placeNodes(map, width, height, (n) => (map.nodes.indexOf(n) < named ? Math.max(24, short(n.title).length * 7) : 20));
    const lines = map.edges.map(([a, b]) => svg('line', { x1: at[a].x, y1: at[a].y, x2: at[b].x, y2: at[b].y }));
    const light = (i) => {
      el.classList.toggle('lit', i !== null);
      lines.forEach((l, k) => l.classList.toggle('on', i !== null && map.edges[k].includes(i)));
      dots.forEach((d, k) => d.classList.toggle('on', i !== null && near[i].has(k)));
    };
    const dots = map.nodes.map((n, i) => {
      const r = 5 + Math.min(7, Math.sqrt(n.degree) * 2);
      return svg(
        'g',
        {
          class: ['v-node', n.missing ? 'missing' : '', i < named ? '' : 'quiet'].join(' '),
          transform: `translate(${at[i].x.toFixed(1)} ${at[i].y.toFixed(1)})`,
          tabindex: '0',
          role: 'button',
          'aria-label': n.missing ? tr('{title}, not written yet', { title: n.title }) : tr('{title}, {n} links', { title: n.title, n: n.degree }),
          onclick: () => open(n),
          onkeydown: (ev) => (ev.key === 'Enter' || ev.key === ' ') && (ev.preventDefault(), open(n)),
          onpointerenter: () => light(i),
          onpointerleave: () => light(null),
          onfocus: () => light(i),
          onblur: () => light(null),
        },
        svg('circle', { class: 'v-hit', r: 16 }),
        svg('circle', { class: 'v-dot', r }),
        svg('text', { y: r + 14 }, short(n.title)),
        svg('title', {}, n.title),
      );
    });
    const el = svg('svg', { viewBox: `0 0 ${width} ${height}`, height, role: 'group', 'aria-label': tr('Links between the notes') }, lines, dots);
    clear(box, el);
  };
  let drawn = 0;
  new ResizeObserver(([e]) => {
    const width = Math.round(e.contentRect.width);
    if (width && width !== drawn) draw((drawn = width));
  }).observe(box);
  return box;
}
