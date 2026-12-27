// Small pieces that several views draw.

import { h, icon } from '../dom.js';
import { agentName, glyph } from '../store.js';
import { tr } from '../i18n.js';

export const agentBadge = (id) => h(`span.agent-badge.${id}`, { title: agentName(id), 'aria-hidden': 'true' }, glyph(id));

/** The bar at the top of every page: menu button on phones, title, what one can do. */
export function topbar(ctx, title, ...more) {
  return h('header.bar', h('button.icon-btn.menu-btn', { type: 'button', onclick: ctx.toggleDrawer, 'aria-label': tr('Menu') }, icon('menu')), typeof title === 'string' ? h('h1.bar-title', title) : title, more);
}

/** A page that scrolls below its bar. */
export const page = (bar, ...body) => h('section.view', bar, h('div.page', h('div.page-inner', body)));

export const tokensText = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} B` : n >= 1e6 ? `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n ?? 0)));

/** A thin bar for "so much of it is used". */
export function meter(share, label) {
  const pct = Math.max(0, Math.min(100, share * 100));
  return h(`span.meter${pct >= 90 ? '.full' : pct >= 70 ? '.high' : ''}`, { role: 'meter', 'aria-valuenow': String(Math.round(pct)), 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': label }, h('span', { style: { width: `${pct}%` } }));
}
