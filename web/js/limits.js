// The usage limits of the accounts: their names, how much is left, whether it
// is used faster than its time passes, and the accounts of an agent taken
// together. No DOM; the server uses the names too.

import { tr } from './i18n.js';

/** "five_hour" -> "5 hours"; a window of n minutes ("300m") the same way. */
export function limitName(id, say = tr) {
  const known = { five_hour: '5 hours', primary: '5 hours', seven_day: 'Week', secondary: 'Week', seven_day_opus: 'Week, Opus', seven_day_sonnet: 'Week, Sonnet' }[id];
  if (known) return say(known);
  const [, minutes, whose] = /^(\d+)m(?::(.+))?$/.exec(id) ?? [];
  if (whose) return `${limitName(`${minutes}m`, say)}, ${whose}`;
  const min = Number(minutes);
  if (min === 300) return say('5 hours');
  if (min) return min === 10080 ? say('Week') : min % 1440 === 0 ? say('{n} days', { n: min / 1440 }).replace('{n}', min / 1440) : say('{n} hours', { n: Math.round(min / 60) }).replace('{n}', Math.round(min / 60));
  return String(id).replace(/^seven_day_/, `${say('Week')}, `).replaceAll('_', ' ');
}

const WEEK = 10080;
const KINDS = ['session', 'weekly', 'monthly'];
const KIND_LABEL = { session: 'Session', weekly: 'Weekly', monthly: 'Monthly' };
const OWN_LABEL = { session: '{whose} session', weekly: '{whose} weekly', monthly: '{whose} monthly' };
const clamp = (n) => Math.max(0, Math.min(100, n));

/** A limit as the agent names it -> { id, kind, label, minutes, used, resetsAt }. */
export function windowOf({ id, label, used, resetsAt }) {
  const w = { id, used: clamp(used), resetsAt: resetsAt || null };
  if (id === 'five_hour') return { ...w, kind: 'session', label: tr('Session'), minutes: 300 };
  if (id === 'seven_day') return { ...w, kind: 'weekly', label: tr('Weekly'), minutes: WEEK };
  if (id === 'monthly_spend') return { ...w, kind: 'monthly', label: tr('Monthly spend'), minutes: null };
  if (id === 'monthly_credits') return { ...w, kind: 'monthly', label: tr('Monthly credit limit'), minutes: null };
  const [, model] = /^seven_day_(.+)$/.exec(id) ?? [];
  if (model) return { ...w, kind: 'weekly', label: label ?? model[0].toUpperCase() + model.slice(1).replaceAll('_', ' '), minutes: WEEK };
  const [, minutes, whose] = /^(\d+)m(?::(.+))?$/.exec(id) ?? [];
  if (!minutes) return { ...w, kind: 'other', label: label ?? limitName(id), minutes: null };
  const kind = minutes >= 43200 ? 'monthly' : minutes >= WEEK ? 'weekly' : 'session';
  return { ...w, kind, label: whose ? tr(OWN_LABEL[kind], { whose }) : tr(KIND_LABEL[kind]), minutes: Number(minutes), whose };
}

const rank = (w) => (KINDS.indexOf(w.kind) + 1 || 4) + (w.whose ? 10 : 0);
const byRank = (a, b) => (a.whose && b.whose ? a.whose.localeCompare(b.whose) : 0) || rank(a) - rank(b);

/** Every limit of one account, in the order they are shown. */
export const windowsOf = (account) => (account?.limits ?? []).map(windowOf).sort(byRank);

export const leftOf = (w) => Math.round(100 - w.used);

/** How much of the window's time is over, 0 to 1; null without a known start and end. */
export function elapsed(w, now) {
  if (!w.resetsAt || !w.minutes) return null;
  const length = w.minutes * 60_000;
  return Math.max(0, Math.min(1, (length - (w.resetsAt - now)) / length));
}

/** What would be left now if it were used evenly, in percent. */
export function evenLeft(w, now) {
  const e = elapsed(w, now);
  return e === null ? null : Math.round((1 - e) * 100);
}

/** ahead: used faster than the time passes | on | under. */
export const paceOf = (used, share) => (share === null ? null : used - share * 100 > 5 ? 'ahead' : used - share * 100 < -5 ? 'under' : 'on');

/** "2d 4h", "2h 5m", "5m"; never "0m" while some of it is left. */
export function span(ms) {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  const [d, h, m] = [Math.floor(min / 1440), Math.floor((min % 1440) / 60), min % 60];
  if (d) return tr('{d}d {h}h', { d, h });
  return h ? tr('{h}h {m}m', { h, m }) : tr('{m}m', { m: ms > 0 ? Math.max(1, m) : 0 });
}

/** When it resets, as "resets in 2h 5m", with `style` "in" as "in 2h 5m", "refill" as "↻ 2h 5m". */
export function resetsIn(w, now, style = 'full') {
  if (!w.resetsAt) return null;
  const ms = w.resetsAt - now;
  if (ms <= 0) return tr('resets now');
  if (ms < 60_000) return tr('resets in a moment');
  return style === 'refill' ? `↻ ${span(ms)}` : tr(style === 'in' ? 'in {span}' : 'resets in {span}', { span: span(ms) });
}

/** The same account on several machines is one, with its newest reading. Without an address nobody can tell. */
export function accountsOf(usage) {
  const out = new Map();
  for (const a of usage) {
    if (!a.limits?.length) continue;
    const key = a.account?.email ? [a.agent, a.account.email.toLowerCase(), a.account.org ?? ''].join('\n') : [a.agent, '', a.machineId].join('\n');
    const known = out.get(key);
    const machines = [...(known?.machines ?? []), a.machine];
    out.set(key, { ...(known && known.at >= a.at ? known : a), key, machines });
  }
  return [...out.values()];
}

// How much a plan holds, compared with the smallest. For Claude that is known of the session only.
const SIZE = { codex: { plus: 1, prolite: 5, pro: 20 }, claude: { pro: 1, max: 5, ultra: 20 } };
const sizeOf = (a, kind) => ((a.agent === 'codex' && kind !== 'monthly') || (a.agent === 'claude' && kind === 'session') ? SIZE[a.agent][String(a.plan).toLowerCase()] : undefined);

/** With the week used up, a session has nothing left either, until the week resets. */
function usable(account, w, all, now) {
  const week = w.kind === 'session' && all.find((x) => x.used >= 100 && (account.agent === 'claude' ? x.id === 'seven_day' : account.agent === 'codex' && x.kind === 'weekly'));
  if (!week) return { account, window: w, refill: w.used };
  const from = Math.max(now, account.at ?? 0);
  let [resetsAt, refill] = [null, 0];
  if (week.resetsAt > from && w.resetsAt > from) {
    if (w.resetsAt <= week.resetsAt) [resetsAt, refill] = [week.resetsAt, 100];
    else if (w.used >= 100) [resetsAt, refill] = [w.resetsAt, 100];
    else [resetsAt, refill] = [week.resetsAt, 100 - w.used];
  }
  return { account, window: { ...w, used: 100, resetsAt, minutes: null }, refill };
}

/**
 * The accounts by agent, each kind of limit over all of its accounts:
 * [{ agent, accounts, windows: [{ id, kind, label, left, pace, columns: [{ account, window, refill, restores }], next }] }]
 * A column without a window is an account that has no such limit; `next` is { at, percent }, the next refill.
 */
export function poolsOf(usage, now) {
  const agents = groupBy(accountsOf(usage), (a) => a.agent);
  return [...agents].map(([agent, list]) => {
    const read = new Map(list.map((a) => [a, windowsOf(a)]));
    const first = (a) => usable(a, read.get(a)[0], read.get(a), now).window.resetsAt ?? Infinity;
    const accounts = [...list].sort((a, b) => (first(a) === first(b) ? 0 : first(a) - first(b)) || a.key.localeCompare(b.key));
    const pools = new Map();
    for (const a of accounts)
      for (const w of read.get(a)) {
        // Codex names its limits by their length, which may differ between plans.
        const key = agent === 'codex' && w.id !== 'monthly_credits' ? w.kind : w.id;
        if (!pools.has(key)) pools.set(key, new Map());
        if (!pools.get(key).has(a)) pools.get(key).set(a, usable(a, w, read.get(a), now));
      }
    const windows = [...pools].map(([id, members]) => pool(id, [...members.values()], accounts.map((a) => members.get(a) ?? { account: a, window: null }), now));
    return { agent, accounts, windows: windows.sort(byRank) };
  });
}

function groupBy(list, of) {
  const out = new Map();
  for (const x of list) out.set(of(x), [...(out.get(of(x)) ?? []), x]);
  return out;
}

function pool(id, members, columns, now) {
  const { kind, label, whose } = members[0].window;
  const sizes = members.map((m) => sizeOf(m.account, kind));
  // One plan of unknown size, and every account counts the same.
  const weight = new Map(members.map((m, i) => [m, sizes.every(Boolean) ? sizes[i] : 1]));
  const mean = (list, of) => list.reduce((n, m) => n + of(m) * weight.get(m), 0) / list.reduce((n, m) => n + weight.get(m), 0);
  const total = members.reduce((n, m) => n + weight.get(m), 0);
  const timed = members.filter((m) => elapsed(m.window, now) !== null);
  const restores = (m) => Math.round((m.refill * weight.get(m)) / total);
  const next = members
    .filter((m) => m.window.resetsAt > now)
    .map((m) => ({ at: m.window.resetsAt, percent: restores(m) }))
    .sort((a, b) => a.at - b.at)
    .find((r) => r.percent > 0);
  return { id, kind, label, whose, left: Math.round(100 - mean(members, (m) => m.window.used)), pace: timed.length ? paceOf(mean(timed, (m) => m.window.used), mean(timed, (m) => elapsed(m.window, now))) : null, columns: columns.map((c) => (c.window ? { ...c, restores: restores(c) } : c)), next: next ?? null };
}
