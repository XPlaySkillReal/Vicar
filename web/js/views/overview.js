// The overview: every session on every machine, sorted by what it wants from
// you. Questions can be answered right here, new answers are read here in
// short; what works or rests is a plain list below.

import { h, clear, icon, duration } from '../dom.js';
import { state, on, allSessions, agentName, glyph, sessionTitle, findSession, folderName, tildify } from '../store.js';
import { groupSessions } from '../find.js';
import { questionCard } from './question-card.js';
import { markdown } from '../chat-view.js';
import { brief } from '../brief.js';
import { askNewSession } from './new-session.js';
import { tr } from '../i18n.js';

/** "for 4 min", or nothing while Vicar has not seen its status change. */
export const sinceText = (s) => (s.since ? tr('for {time}', { time: duration(Date.now() - s.since) }) : '');

/** Where a session runs: its workspace, its folder if that says more, its machine if there are several. */
export function placeOf(s, machines = state.fleet.tree.length) {
  return [s.workspace.label, folderName(s.cwd, s.workspace.label), machines > 1 ? s.machine.label : null].filter(Boolean).join(' · ');
}

export class OverviewView {
  constructor(ctx) {
    this.ctx = ctx;
    this.sub = h('div.sub');
    const topbar = h(
      'header.topbar',
      h('button.icon-btn.menu-btn', { onclick: ctx.toggleDrawer, 'aria-label': tr('Menu') }, icon('menu')),
      h('div.grow', h('h1', tr('Overview')), this.sub),
      h('button.btn', { type: 'button', 'aria-label': tr('New session'), onclick: () => askNewSession(ctx) }, icon('plus'), h('span.hide-narrow', tr('New session'))),
    );
    this.body = h('div.page-inner.ov');
    this.cards = new Map(); // session id -> { key, el }: a card you are typing into stays
    this.el = h('section.main', { style: { flex: 1, minHeight: 0 } }, topbar, h('div.page', this.body));
    this.unsubs = [on(['fleet', 'questions', 'tasks', 'overlaps'], () => this.render())];
    const clock = setInterval(() => this.render(), 30000);
    this.unsubs.push(() => clearInterval(clock));
    this.render();
  }

  destroy() {
    this.unsubs.forEach((u) => u());
  }

  open(id) {
    this.ctx.navigate(`#/s/${encodeURIComponent(id)}`);
  }

  render() {
    const sessions = allSessions();
    const groups = groupSessions(sessions);
    const total = Object.values(groups).reduce((n, g) => n + g.length, 0);
    const online = state.fleet.tree.filter((m) => m.status === 'online').length;
    this.sub.textContent = tr('{sessions} on {machines}', {
      sessions: tr(total === 1 ? '1 session' : '{n} sessions', { n: total }),
      machines: tr(online === 1 ? '1 machine' : '{n} machines', { n: online }),
    });
    const down = state.fleet.tree.filter((m) => m.status !== 'online');
    const waiting = groups.blocked.map((s) => this.waiting(s));
    const parts = [
      down.length ? h('div.ov-down', down.map((m) => h('div.row', h(`span.dot.${m.status}`), h('strong', m.label), h('span.faint', m.error ?? tr(m.status))))) : null,
      state.overlaps.length ? h('div.ov-overlaps', state.overlaps.map((o) => this.overlap(o))) : null,
      total && !waiting.length && !groups.unread.length ? h('p.ov-calm', icon('check'), tr('Nothing is waiting for you.')) : null,
      waiting.length || groups.unread.length
        ? h(
            // Both: side by side where there is room.
            'div.ov-now' + (waiting.length && groups.unread.length ? '.both' : ''),
            this.section('blocked', tr('Needs you'), waiting, 'div.ov-cards'),
            this.section('done', tr('New answers'), groups.unread.map((s) => this.answer(s)), 'div.ov-cards'),
          )
        : null,
      this.section('working', tr('At work'), groups.working.map((s) => this.row(s)), 'div.ov-list'),
      this.section('idle', tr('Ready for a task'), groups.idle.map((s) => this.row(s)), 'div.ov-list'),
      total
        ? null
        : h(
            'div.welcome',
            h('h2', tr('No agents are running yet.')),
            h('p', tr('Start one here, or in herdr: every session shows up on this page by itself.')),
            h('button.btn.primary', { type: 'button', onclick: () => askNewSession(this.ctx) }, icon('plus'), tr('New session')),
          ),
    ].filter(Boolean);
    for (const id of this.cards.keys()) if (!groups.blocked.some((s) => s.id === id)) this.cards.delete(id);
    // Moving an element takes the focus out of it: put it back.
    const focused = this.body.contains(document.activeElement) ? document.activeElement : null;
    clear(this.body, parts);
    if (focused?.isConnected) focused.focus({ preventScroll: true });
  }

  /** Agents that may change the same files under each other's hands. */
  overlap(o) {
    const all = allSessions();
    const who = o.sessions.map((id) => all.find((s) => s.id === id)).filter(Boolean);
    return h(
      'div.callout.warn',
      h('div', tr('At work in the same folder, so they may change the same files: {dir}', { dir: tildify(o.root) })),
      h('div.row', who.map((s) => h('button.btn.small', { type: 'button', onclick: () => this.open(s.id) }, sessionTitle(s)))),
      h('div.faint', tr('Next time, let one of them work in its own copy of the project (New session).')),
    );
  }

  section(status, title, items, list) {
    if (!items.length) return null;
    return h('section.ov-group', h('h2', h(`span.dot.${status}`), title, h('span.ov-count', String(items.length))), h(list, items));
  }

  head(s) {
    return h(
      'button.ov-head',
      { type: 'button', onclick: () => this.open(s.id) },
      h('span.glyph', { title: agentName(s.agent) }, glyph(s.agent)),
      h('span.ov-names', h('strong', sessionTitle(s)), h('span.faint', placeOf(s))),
      h('span.faint.ov-since', sinceText(s)),
    );
  }

  /** Stands until its question changes, so a half-typed answer survives. */
  waiting(s) {
    const q = (state.questions ?? []).find((x) => x.sessionId === s.id && !x.orchestrator);
    const key = JSON.stringify([q ?? null, sessionTitle(s), placeOf(s)]);
    const kept = this.cards.get(s.id);
    if (kept?.key === key) {
      kept.el.querySelector('.ov-since').textContent = sinceText(s);
      return kept.el;
    }
    const el = h(
      'article.ov-card.blocked',
      this.head(s),
      q ? questionCard({ ...q }, { showLabel: false, open: () => this.open(s.id) }) : h('button.btn', { type: 'button', onclick: () => this.open(s.id) }, icon('terminal'), tr('Open session')),
    );
    this.cards.set(s.id, { key, el });
    return el;
  }

  answer(s) {
    const task = this.taskOf(s);
    const short = task?.brief || brief(task?.result);
    return h(
      'article.ov-card.done',
      this.head(s),
      short ? h('div.ov-text.cv-text', markdown(short)) : null,
      h(
        'div.row',
        h('button.btn.small', { type: 'button', onclick: () => this.open(s.id) }, tr('Read the answer')),
        h('button.btn.small.ghost', { type: 'button', onclick: () => findSession(s.id) && this.ctx.socket.send({ type: 'seen', id: s.id }) }, icon('check'), tr('Mark as read')),
      ),
    );
  }

  row(s) {
    const task = s.status === 'working' ? this.taskOf(s) : null;
    return h(
      'button.ov-row',
      { type: 'button', onclick: () => this.open(s.id) },
      h('span.glyph', { title: agentName(s.agent) }, glyph(s.agent)),
      h('span.ov-names', h('strong', sessionTitle(s)), h('span.faint', placeOf(s))),
      h('span.ov-task', task?.text ?? ''),
      h('span.faint.ov-since', sinceText(s)),
    );
  }

  /** The last task Vicar gave it. */
  taskOf(s) {
    return state.tasks.filter((t) => t.sessionId === s.id).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  }
}
