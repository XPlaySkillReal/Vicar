// How much is used of the usage limits: cards per agent on the usage page, with
// all of its accounts in one bar, and the short form next to a thread. The
// numbers come from limits.js.

import { h, clear, icon } from '../dom.js';
import { evenUsed, paceOf, elapsed, poolsOf, resetsIn, span, usedOf, windowsOf } from '../limits.js';
import { popover } from '../menu.js';
import { agentName, state } from '../store.js';
import { usagePrefs } from '../usage-prefs.js';
import { agentBadge } from './parts.js';
import { locale, tr } from '../i18n.js';

const PACE = {
  ahead: ['trendUp', 'Ahead of pace: used faster than the time passes'],
  on: ['gauge', 'On pace with the time'],
  under: ['trendDown', 'Under pace: there is room for the rest of the time'],
};
const PACE_SHORT = { ahead: 'Ahead of pace', on: 'On pace', under: 'Under pace' };

const at = (ts) => new Date(ts).toLocaleString(locale(), { ...(new Date(ts).toDateString() === new Date().toDateString() ? {} : { weekday: 'short', day: 'numeric', month: 'short' }), hour: 'numeric', minute: '2-digit' });

/** "me@example.com" -> "ME": tells accounts apart without showing the address. */
export function initials(email) {
  const [name = '', domain = ''] = email.split('@');
  return `${name[0] ?? ''}${domain[0] ?? ''}`.toUpperCase() || '?';
}

function chip(email) {
  const hue = Math.abs([...email].reduce((n, c) => (n * 31 + c.charCodeAt(0)) | 0, 0)) % 360;
  return h('span.account-chip', { role: 'img', 'aria-label': tr('Account {who}', { who: initials(email) }), style: { background: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` } }, initials(email));
}

const accountName = (a) => (a.account?.email ? chip(a.account.email) : h('span.account-name', a.machine));
const credits = (n) => tr(n === 1 ? '{n} reset credit banked' : '{n} reset credits banked', { n });

export class LimitCards {
  constructor() {
    this.el = h('div.limit-pools');
  }

  close() {
    this.shut?.();
  }

  render() {
    this.close();
    this.now = Date.now();
    const pools = poolsOf(state.usage, this.now);
    const many = state.fleet.tree.length > 1;
    const problems = state.usage.filter((a) => a.error).map((a) => `${many ? `${a.machine} · ` : ''}${agentName(a.agent)}: ${a.error}`);
    clear(
      this.el,
      pools.map((p) => h(`section.limit-pool.of-${p.agent}`, h('h2', agentBadge(p.agent), agentName(p.agent)), p.windows.map((w) => this.card(w)))),
      pools.length || problems.length ? null : h('p.faint', tr('No agent on your machines reports usage limits.')),
      problems.length ? h('div.limit-problems', { role: 'status' }, icon('alert'), h('div', problems.map((p) => h('p', p)))) : null,
    );
  }

  card(w) {
    const pace = PACE[w.pace];
    const several = w.columns.length > 1;
    return h(
      'article.limit-card',
      h(
        'div.limit-head',
        h('h3', w.label),
        h('div.limit-used', h('b', `${w.used}%`), h('span', tr('used')), pace ? h('span.pace', { role: 'img', title: tr(pace[1]), 'aria-label': tr(pace[1]) }, icon(pace[0])) : null),
        w.next && several ? h('div.limit-next', h('b', `↻ −${w.next.percent}%`), ` ${tr('in {span}', { span: span(w.next.at - this.now) })}`) : null,
      ),
      h('div.limit-bar', h('div.limit-grid', { style: { gridTemplateColumns: `repeat(${w.columns.length}, minmax(0, 1fr))` } }, w.columns.map((c, i) => (c.window ? this.segment(c, i + 1, several) : null)))),
    );
  }

  /** One account in the bar, and its line below where the bar is too narrow for words. */
  segment({ account, window: w, refill, restores }, n, several) {
    const used = usedOf(w);
    const even = evenUsed(w, this.now);
    const banked = account.credits || 0;
    const reset = resetsIn(w, this.now);
    const short = resetsIn(w, this.now, 'refill');
    const label = [`${account.account?.email ? tr('Account {who}', { who: initials(account.account.email) }) : several ? account.machine : agentName(account.agent)}: ${tr('{n}% used', { n: used })}`, reset, even === null ? null : tr('{n}% of the time passed', { n: even }), banked ? credits(banked) : null].filter(Boolean).join(', ');
    const ticket = banked ? h('span.banked', icon('ticket'), String(banked)) : null;
    const open = this.opener(() => this.details(account, w, several && w.resetsAt ? restores : 0));
    return [
      h(
        `button.limit-seg${several ? '' : '.single'}`,
        { type: 'button', 'aria-label': label, 'aria-haspopup': 'dialog', style: { gridColumn: String(n), gridRow: '1' }, ...open },
        h('span.seg-fill', { style: { width: `${used}%` } }),
        used > 0 && refill > 0 && w.resetsAt ? h('span.seg-hatch', { style: { left: `${Math.max(0, used - refill)}%`, width: `${Math.min(used, refill)}%` } }) : null,
        even === null ? null : h('span.seg-even', { style: { left: `clamp(3px, ${even}%, calc(100% - 3px))` } }, h('i'), h('i')),
        h('span.seg-n', String(n)),
        h('span.seg-text', several ? [accountName(account), h('b', `${used}%`)] : null, short || ticket ? h(`span.seg-reset${!several && even > 50 ? '.start' : ''}`, short, short && ticket ? ' · ' : null, ticket) : null),
      ),
      h('button.limit-row', { type: 'button', 'aria-label': label, 'aria-haspopup': 'dialog', style: { gridRow: String(n + 1) }, ...open }, h('span.row-n', String(n)), account.account?.email ? chip(account.account.email) : h('span.account-name', several ? account.machine : agentName(account.agent)), h('b', `${used}%`), h('span.row-reset', short, short && ticket ? ' · ' : null, ticket?.cloneNode(true))),
    ];
  }

  /** Shows it on hover, and keeps it after a click until one elsewhere. */
  opener(content) {
    let timer = null;
    const show = (anchor, pinned) => {
      if (this.anchor === anchor && anchor.getAttribute('aria-expanded') === 'true') {
        this.pinned ||= pinned;
        return;
      }
      this.anchor = anchor;
      this.pinned = pinned;
      this.shut = popover(anchor, content, { cls: 'limit-pop', side: 'top', role: 'dialog' });
      const pop = document.querySelector('.limit-pop');
      pop.setAttribute('aria-label', tr('Limits'));
      pop.addEventListener('pointerenter', () => clearTimeout(this.leaving));
      pop.addEventListener('pointerleave', leave);
    };
    const leave = (ev) => {
      clearTimeout(timer);
      if (ev.pointerType !== 'mouse' || this.pinned) return;
      clearTimeout(this.leaving);
      this.leaving = setTimeout(() => !this.pinned && this.close(), 150);
    };
    return {
      onpointerenter: (ev) => {
        if (ev.pointerType !== 'mouse' || this.pinned) return;
        const anchor = ev.currentTarget;
        clearTimeout(this.leaving);
        timer = setTimeout(() => anchor.isConnected && show(anchor, false), 120);
      },
      onpointerleave: leave,
      onclick: (ev) => (clearTimeout(timer), show(ev.currentTarget, true)),
    };
  }

  details(a, w, restores) {
    const row = (label, ...value) => h('div', h('dt', label), h('dd', value));
    const even = evenUsed(w, this.now);
    const email = a.account?.email;
    const address = email ? h('button.hidden-mail', { type: 'button', title: tr('Click to show or hide the address'), 'aria-label': tr('Click to show or hide the address'), onclick: (ev) => ev.currentTarget.classList.toggle('shown') }, email) : null;
    return [
      h('div.limit-who', h('strong', agentBadge(a.agent), agentName(a.agent)), address),
      h('dl', a.plan ? row(tr('Plan'), a.plan[0].toUpperCase() + a.plan.slice(1)) : null, row(tr('Signed in'), a.machines.join(', '))),
      h(
        'dl',
        row(tr('Used'), `${usedOf(w)}%`),
        w.resetsAt ? row(tr('Resets'), w.resetsAt > this.now ? `${at(w.resetsAt)} · ${resetsIn(w, this.now, 'in')}` : tr('now')) : null,
        even === null ? null : row(tr('Even pace'), tr('{n}% used by now', { n: even })),
        restores > 0 ? row(tr('Restores'), tr('{n}% of all accounts', { n: restores })) : null,
        a.credits ? row(tr('Banked'), credits(a.credits)) : null,
      ),
    ];
  }
}

let folded = true; // the limits next to a thread; the same in every thread

/** The limits of a thread's account: the week in one line, all of them unfolded. */
export function threadLimits(machineId, agent) {
  const windows = windowsOf(state.usage.find((a) => a.machineId === machineId && a.agent === agent));
  if (!windows.length) return null;
  const now = Date.now();
  const read = windows.map((w) => {
    const [used, even] = [usedOf(w), evenUsed(w, now)];
    const pace = paceOf(w.used, elapsed(w, now));
    const ahead = pace === 'ahead' && used < 100 && used > even && even > 0;
    return { w, used, even, pace, ahead, tone: used >= 90 ? '.bad' : used >= 80 || ahead ? '.warn' : '' };
  });
  const week = read.find((r) => r.w.kind === 'weekly' && !r.w.whose && (agent !== 'claude' || r.w.id === 'seven_day'));
  const short = week ? [week] : read.slice(0, read.length > 3 ? 2 : 3);
  return h(
    'details.det-block.det-limits',
    { open: !folded, ontoggle: (ev) => ev.currentTarget.isConnected && (folded = !ev.currentTarget.open) },
    // Noted with the click: 'toggle' comes later, and drawn again before it, the block would fold again.
    h('summary', { onclick: (ev) => (folded = ev.currentTarget.parentElement.open) }, agentBadge(agent), h('span', agentName(agent)), week ? h('span.faint.when-folded', week.w.label) : null, h('span.grow'), h('span.when-folded.num', { title: tr('used') }, short.map((r) => h(`span.limit-value${r.tone}`, `${r.used}%`))), icon('chevron')),
    h(
      'div.det-limit-rows',
      read.map(({ w, used, even, pace, ahead, tone }) => {
        const more = [`${w.label}: ${tr('{n}% used', { n: used })}`, pace ? `${tr(PACE_SHORT[pace])} · ${tr('{n}% of the time passed', { n: even })}` : null, w.resetsAt > now ? `${resetsIn(w, now)} · ${at(w.resetsAt)}` : null].filter(Boolean);
        return h(
          `a.limit-tile${tone}${w.label.length > 9 ? '.long' : ''}`,
          { href: '#/usage', title: more.join('\n'), 'aria-label': more.join('. '), onclick: () => usagePrefs({ tab: 'limits' }) },
          h('span.tile-fill', { style: { width: `${used}%` } }),
          even === null ? null : h('span.tile-even', { style: { left: `clamp(3px, ${even}%, calc(100% - 4px))` } }),
          h('span.tile-label', w.label),
          h('span.limit-value', ahead ? icon('trendUp') : null, `${used}%`),
        );
      }),
    ),
  );
}
