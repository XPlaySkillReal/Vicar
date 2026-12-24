// Usage limits, the way the agents show them (see usage.js on the server):
// a compact strip in a session's header, a panel beside the orchestrator and
// one overview of every agent's account. Limits belong to an account, which
// Vicar keeps per machine and agent; contexts belong to a session.

import { h, clear, icon, timeAgo } from '../dom.js';
import { post } from '../api.js';
import { state, on, allSessions, agentName, sessionTitle } from '../store.js';
import { toast } from '../toast.js';
import { cacheChip } from './cache.js';
import { tr } from '../i18n.js';

const WINDOW_LABEL = { '5h': '5 hours', week: 'Week', month: 'Month', day: 'Day' };

function usage() {
  return state.usage ?? { accounts: [], contexts: {}, warnings: {}, checkable: [] };
}

export function accountFor(machineId, kind) {
  return usage().accounts.find((a) => a.machineId === machineId && a.kind === kind) ?? null;
}

/** "5 hours", "Week (Sonnet only)", "Week · Gemini". */
function limitName(l) {
  const base = WINDOW_LABEL[l.window] ? tr(WINDOW_LABEL[l.window]) : l.label;
  return l.scope && l.scope !== 'all models' ? `${base} · ${l.scope}` : base;
}

function level(used) {
  return used >= 90 ? 'full' : used >= 70 ? 'high' : 'ok';
}

function resetText(l) {
  if (l.resetsAt) {
    const ms = l.resetsAt - Date.now();
    if (ms <= 0) return tr('reset by now');
    const m = Math.round(ms / 60000);
    const h = Math.floor(m / 60);
    const span = h >= 24 ? tr('{d} d {h} h', { d: Math.floor(h / 24), h: h % 24 }) : h ? tr('{h} h {m} min', { h, m: m % 60 }) : tr('{m} min', { m });
    return tr('resets in {span}', { span });
  }
  return l.resets ? tr('resets {when}', { when: l.resets }) : '';
}

/** One limit as a labelled bar. */
function meter(l, { compact = false } = {}) {
  const used = Math.max(0, Math.min(100, l.used));
  return h(
    `div.u-meter.${level(used)}${compact ? '.compact' : ''}`,
    { title: `${limitName(l)}: ${tr('{n}% used', { n: Math.round(used) })}${resetText(l) ? ` · ${resetText(l)}` : ''}` },
    h('span.u-name', limitName(l)),
    h('span.u-bar', h('span.u-fill', { style: { width: `${used}%` } })),
    h('span.u-pct', `${Math.round(used)}%`),
    compact ? null : h('span.u-reset', resetText(l)),
  );
}

function contextMeter(c) {
  const used = Math.max(0, Math.min(100, c.used));
  return h(
    `div.u-meter.ctx.${level(used)}`,
    { title: tr('Context window: {n}% full', { n: Math.round(used) }) },
    h('span.u-name', tr('Context')),
    h('span.u-bar', h('span.u-fill', { style: { width: `${used}%` } })),
    h('span.u-pct', `${Math.round(used)}%`),
  );
}

/** Read an agent's limits from its own usage view (it must be idle). */
export async function checkUsage(target, btn) {
  if (btn) {
    btn.disabled = true;
    btn.classList.add('busy');
  }
  try {
    await post('/api/usage/check', target);
  } catch (err) {
    toast(err.message, { level: 'warn' });
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove('busy');
    }
  }
}

function checkButton(target, { label = true } = {}) {
  const btn = h(
    'button.btn.small.ghost.u-check',
    { type: 'button', title: tr("Read the limits now: Vicar opens this agent's usage view for a moment"), onclick: () => checkUsage(target, btn) },
    icon('refresh'),
    label ? h('span', tr('Check')) : null,
  );
  return btn;
}

/**
 * The strip under a session's header: its context and its account's limits.
 * Returns an element that keeps itself up to date; call .dispose() when done.
 */
export function usageStrip(getSession) {
  const el = h('div.usage-strip', { hidden: true });
  const render = () => {
    const s = getSession();
    if (!s?.agent) {
      el.hidden = true;
      return;
    }
    const u = usage();
    const acc = accountFor(s.machine.id, s.agent);
    const ctx = u.contexts?.[s.id];
    const warning = u.warnings?.[s.id]?.text ?? acc?.warning?.text;
    const checkable = u.checkable?.includes(s.agent);
    const parts = [];
    const chip = cacheChip(s.id);
    if (ctx) parts.push(contextMeter(ctx));
    for (const l of acc?.limits ?? []) parts.push(meter(l, { compact: true }));
    if (warning) parts.push(h('span.u-warning', { title: warning }, warning));
    // Nothing read yet is nothing to show: the limits dialog can read them.
    if (!parts.length && !chip) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    clear(
      el,
      chip,
      parts,
      acc?.at ? h('span.faint.u-age', timeAgo(acc.at)) : null,
      checkable && s.status !== 'working' && s.status !== 'blocked' ? checkButton({ session: s.id }, { label: !acc?.limits?.length }) : null,
      h('button.btn.small.ghost', { type: 'button', title: tr('All usage limits'), onclick: () => openUsage() }, tr('All limits')),
    );
  };
  const off = on(['usage', 'cache', 'fleet'], render);
  const tick = setInterval(render, 30000);
  el.dispose = () => {
    off();
    clearInterval(tick);
  };
  render();
  return el;
}

/** Every account Vicar knows or could read: one entry per machine and agent. */
function rows() {
  const u = usage();
  const byKey = new Map();
  const sessions = allSessions().filter((s) => s.agent);
  for (const s of sessions) {
    const key = `${s.machine.id}/${s.agent}`;
    if (!byKey.has(key)) byKey.set(key, { key, machineId: s.machine.id, machine: s.machine.label, kind: s.agent, sessions: [] });
    byKey.get(key).sessions.push(s);
  }
  for (const a of u.accounts) {
    if (!byKey.has(a.key)) byKey.set(a.key, { key: a.key, machineId: a.machineId, machine: a.machine, kind: a.kind, sessions: [] });
    byKey.get(a.key).account = a;
  }
  // The orchestrator's own agent, which is not one of your sessions.
  const o = state.orchestrator;
  if (o?.brainSession && o.brainKind) {
    const machineId = o.brainSession.split('/')[0];
    const key = `${machineId}/${o.brainKind}`;
    if (!byKey.has(key)) byKey.set(key, { key, machineId, machine: state.fleet.tree.find((m) => m.id === machineId)?.label ?? machineId, kind: o.brainKind, sessions: [] });
    byKey.get(key).orchestrator = true;
  }
  return [...byKey.values()].sort((a, b) => Number(Boolean(b.orchestrator)) - Number(Boolean(a.orchestrator)) || (b.account?.limits?.length ?? 0) - (a.account?.limits?.length ?? 0) || a.machine.localeCompare(b.machine));
}

/** How to read a row now: an idle session of that agent, or the orchestrator between turns. */
function checkTarget(row) {
  if (!usage().checkable?.includes(row.kind)) return null;
  const idle = row.sessions.find((s) => s.status === 'idle' || s.status === 'done');
  if (idle) return { session: idle.id };
  if (row.orchestrator && !state.orchestrator.busy) return { orchestrator: true };
  return null;
}

function accountCard(row, { compact = false } = {}) {
  const acc = row.account;
  const u = usage();
  const target = checkTarget(row);
  // Beside the conversation, one not read yet is a line, not a card.
  if (compact && !acc?.limits?.length && !acc?.warning) {
    return h('div.u-line', h('span.grow', agentName(row.kind), ' ', h('span.faint', row.machine)), target ? checkButton(target) : h('span.faint', { title: tr('Not read yet. Vicar can read them while one of its sessions is idle.') }, tr('not read')));
  }
  const contexts = row.sessions.map((s) => [s, u.contexts?.[s.id]]).filter(([, c]) => c);
  const checkable = u.checkable?.includes(row.kind);
  return h(
    'div.u-account',
    h(
      'div.u-head',
      h('strong', agentName(row.kind)),
      h('span.faint', row.machine),
      row.orchestrator ? h('span.badge', tr('Orchestrator')) : null,
      acc?.plan && !compact ? h('span.badge', acc.plan) : null,
      h('span.grow'),
      acc?.at ? h('span.faint.u-age', timeAgo(acc.at)) : null,
      target ? checkButton(target) : null,
    ),
    acc?.limits?.length
      ? h('div.u-meters', acc.limits.map((l) => meter(l)))
      : h(
          'p.faint.u-none',
          checkable
            ? target
              ? tr('Not read yet. "Check" opens its usage view for a moment.')
              : tr('Not read yet. Vicar can read them while one of its sessions is idle.')
            : tr('{agent} does not show its usage limits in the terminal.', { agent: agentName(row.kind) }),
        ),
    acc?.warning ? h('div.callout.warn.u-warn', acc.warning.text) : null,
    contexts.length && !compact
      ? h(
          'div.u-contexts',
          contexts.map(([s, c]) => h('div.u-ctx-row', h('span.u-ctx-name', sessionTitle(s)), contextMeter(c))),
        )
      : null,
  );
}

/** The overview: every agent's account, for the orchestrator's side and the dialog. */
export function usageOverview({ compact = false } = {}) {
  const list = rows().filter((r) => !compact || r.account?.limits?.length || r.account?.warning || r.orchestrator || usage().checkable?.includes(r.kind));
  if (!list.length) return h('p.faint.u-none', tr('No agents running.'));
  return h(`div.u-overview${compact ? '.compact' : ''}`, list.map((r) => accountCard(r, { compact })));
}

/** The dialog with all limits. */
export function openUsage() {
  document.querySelector('.usage-backdrop')?.remove();
  const body = h('div');
  const render = () => clear(body, usageOverview());
  const off = on(['usage', 'fleet', 'orchestrator'], render);
  const close = () => {
    off();
    backdrop.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (ev) => ev.key === 'Escape' && close();
  const backdrop = h(
    'div.modal-backdrop.usage-backdrop',
    { onclick: (ev) => ev.target === backdrop && close() },
    h(
      'div.dialog.usage-dialog',
      { role: 'dialog', 'aria-modal': 'true', 'aria-label': tr('Usage limits') },
      h('div.row', h('h4.grow', tr('Usage limits')), h('button.icon-btn', { type: 'button', onclick: close, 'aria-label': tr('Close') }, icon('close'))),
      h(
        'p.faint.u-intro',
        tr('What the agents show about their limits: per login (agent and machine) the 5-hour and weekly windows, and how full each session’s context is. Vicar reads them from the terminal; "Check" opens the agent’s usage view for a moment.'),
      ),
      body,
    ),
  );
  document.addEventListener('keydown', onKey);
  render();
  document.body.append(backdrop);
}
