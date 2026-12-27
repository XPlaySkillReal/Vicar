// The list of threads: what needs you, what works, what was last, and what is
// put aside. The orchestrator stands above them all.

import { h, clear, icon, debounce, duration } from '../dom.js';
import { post, put } from '../api.js';
import { groupThreads, matches, threadFields } from '../find.js';
import { menuItem, menuLine, popover } from '../menu.js';
import { allThreads, findThread, folderName, inApp, lastMoved, on, state, threadState, threadTitle } from '../store.js';
import { toast, toastError } from '../toast.js';
import { agentBadge } from './parts.js';
import { askDeleteThread, askRenameThread } from './thread-dialogs.js';
import { tr } from '../i18n.js';

const RECENT = 25; // more on request
const PAGES = [
  ['usage', 'Usage', 'chart'],
  ['automations', 'Automations', 'clock'],
  ['memory', 'Memory', 'brain'],
  ['souffleur', 'Souffleur', 'quill'],
  ['history', 'History', 'history'],
];

/** "3m", "2h", "5d": how long ago, short enough for the end of a row. */
export function ago(ts, now = Date.now()) {
  const min = Math.floor((now - ts) / 60_000);
  if (min < 1) return tr('now');
  if (min < 60) return `${min} min`;
  if (min < 1440) return `${Math.floor(min / 60)} h`;
  return `${Math.floor(min / 1440)} d`;
}

export class Sidebar {
  constructor({ navigate, openSettings, quickSwitch, onUnlock }) {
    Object.assign(this, { navigate, openSettings, onUnlock });
    this.showAll = false;
    this.showSettled = false;
    this.search = h('input.side-search', { type: 'search', placeholder: tr('Search threads'), 'aria-label': tr('Search threads'), oninput: debounce(() => this.render(), 100), onkeydown: (ev) => ev.key === 'Escape' && this.search.value && (ev.stopPropagation(), (this.search.value = ''), this.render()) });
    this.orch = h('button.thread-row.orch-row', { type: 'button', onclick: () => navigate('#/') });
    this.list = h('div.thread-list');
    this.conn = h('span.conn', { hidden: true });
    this.locked = h('form.side-locked', { hidden: true, onsubmit: (ev) => this.unlock(ev) });
    this.pages = h('nav.side-pages', { 'aria-label': tr('Pages') });
    this.el = h(
      'aside.sidebar',
      h('div.side-head', h('a.wordmark', { href: '#/' }, 'Vicar'), this.conn, h('span.grow'), h('button.icon-btn', { type: 'button', title: `${tr('Go to')} (Ctrl+K)`, 'aria-label': tr('Go to'), onclick: quickSwitch }, icon('search')), h('button.icon-btn', { type: 'button', title: tr('New thread'), 'aria-label': tr('New thread'), onclick: () => navigate('#/new') }, icon('plus'))),
      this.locked,
      this.orch,
      h('div.side-find', this.search),
      this.list,
      this.pages,
    );
    on(['fleet', 'view'], () => this.render());
    on(['orchestrator', 'view'], () => this.renderOrch());
    on(['view', 'plans', 'schedules', 'souffleur', 'settings'], () => this.renderPages());
    on('unlocked', () => this.renderLocked());
    on('socket', (s) => {
      this.conn.hidden = s === 'open';
      this.conn.textContent = tr('Reconnecting…');
    });
    setInterval(() => this.render(), 60_000);
    this.render();
    this.renderOrch();
    this.renderPages();
    this.renderLocked();
  }

  render() {
    const q = this.search.value.trim();
    const all = allThreads().filter((t) => !q || matches(q, threadFields(t)));
    const g = groupThreads(all);
    const section = (title, threads, more) => (threads.length ? h('section.side-section', { 'aria-label': title }, h('h2', title, h('span', String(threads.length))), threads.map((t) => this.row(t)), more) : null);
    const recent = q || this.showAll ? g.recent : g.recent.slice(0, RECENT);
    const machines = state.fleet.tree.filter((m) => m.status !== 'online' && m.kind !== 'remote');
    const top = this.list.scrollTop;
    clear(
      this.list,
      section(tr('Needs you'), g.waiting),
      section(tr('Working'), g.working),
      section(tr('Recent'), recent, recent.length < g.recent.length ? h('button.link', { type: 'button', onclick: () => ((this.showAll = true), this.render()) }, tr('Show {n} more', { n: g.recent.length - recent.length })) : null),
      g.settled.length
        ? h('details.side-section', { open: this.showSettled || Boolean(q), ontoggle: (ev) => (this.showSettled = ev.target.open) }, h('summary', tr('Settled'), h('span', String(g.settled.length)), icon('chevron')), this.showSettled || q ? g.settled.map((t) => this.row(t)) : null)
        : null,
      all.length ? null : h('div.side-empty', q ? tr('Nothing found.') : [h('p', tr('No threads yet.')), h('button.btn.small', { type: 'button', onclick: () => this.navigate('#/new') }, icon('plus'), tr('New thread'))]),
      machines.length ? h('section.side-section', h('h2', tr('Machines')), machines.map((m) => h('button.side-machine', { type: 'button', title: m.error ?? '', onclick: () => this.openSettings('machines') }, h(`span.dot.${m.status}`), h('span.grow', m.label), h('span.faint', m.status === 'connecting' ? tr('Connecting…') : m.status === 'missing' ? tr('Set up') : tr('offline'))))) : null,
    );
    this.list.scrollTop = top;
    const waiting = g.waiting.length + (state.orchestrator?.confirms?.length ?? 0) + (state.orchestrator?.question ? 1 : 0);
    document.title = waiting ? `(${waiting}) Vicar` : 'Vicar';
    // On a phone the list is behind the menu button: it says so there.
    document.getElementById('root').dataset.news = waiting ? 'waiting' : g.recent.some((t) => t.unread) ? 'done' : '';
  }

  row(t) {
    const st = threadState(t);
    const active = state.view.kind === 'thread' && state.view.id === t.id;
    const end = st === 'waiting' ? h('span.state.waiting', tr('asks')) : st === 'working' ? h('span.spin') : st === 'done' ? h('span.state.done', tr('new')) : st === 'error' ? h('span.state.error', tr('stopped')) : h('span.when', ago(lastMoved(t)));
    const where = [folderName(t.cwd), t.branch && !/^(main|master)$/.test(t.branch) ? t.branch : null, state.fleet.tree.length > 1 ? t.machine.label : null].filter(Boolean).join(' · ');
    const now = t.todos && st === 'working' ? `${t.todos.done}/${t.todos.total}${t.todos.now ? ` ${t.todos.now}` : ''}` : null;
    return h(
      `div.thread-row${active ? '.active' : ''}${t.unread ? '.unread' : ''}`,
      h(
        'button.row-main',
        { type: 'button', 'aria-current': active ? 'page' : null, onclick: () => this.navigate(`#/t/${encodeURIComponent(t.id)}`), oncontextmenu: (ev) => (ev.preventDefault(), this.menu(t.id, ev.currentTarget)) },
        agentBadge(t.agent),
        h('span.row-text', h('span.row-title', threadTitle(t)), h('span.row-sub', now ?? where)),
        end,
      ),
      h('button.icon-btn.row-more', { type: 'button', title: tr('More'), 'aria-label': tr('More'), 'aria-haspopup': 'menu', onclick: (ev) => this.menu(t.id, ev.currentTarget) }, icon('more')),
    );
  }

  menu(id, anchor) {
    const t = findThread(id);
    if (!t) return;
    popover(anchor, (close) => [
      menuItem({ label: tr('Rename'), icon: 'edit', run: () => (close(), askRenameThread(id)) }),
      menuItem({ label: t.settled ? tr('Move back to recent') : tr('Mark as settled'), icon: 'archive', disabled: t.status !== 'idle', run: () => (close(), put(`/api/threads/${encodeURIComponent(id)}`, { settled: !t.settled }).catch(toastError)) }),
      menuLine(),
      menuItem({ label: tr('Delete thread'), icon: 'trash', danger: true, run: () => (close(), askDeleteThread(id)) }),
    ], { align: 'end' });
  }

  renderOrch() {
    const o = state.orchestrator ?? {};
    const waits = o.confirms?.length || o.held || o.question;
    const on = state.view.kind === 'orchestrator';
    this.orch.classList.toggle('active', on);
    this.orch.setAttribute('aria-current', on ? 'page' : 'false');
    clear(this.orch, h('span.agent-badge.orch', icon('conductor')), h('span.row-text', h('span.row-title', 'Orchestrator')), waits ? h('span.state.waiting', tr('asks')) : o.busy ? h('span.spin') : null);
  }

  renderPages() {
    const waiting = { automations: state.plans.length + state.schedules.filter((s) => s.enabled).length, souffleur: state.souffleur?.proposed ?? 0 };
    clear(
      this.pages,
      PAGES.map(([id, label, name]) => h(`a.side-page${state.view.kind === id ? '.active' : ''}`, { href: `#/${id}`, 'aria-current': state.view.kind === id ? 'page' : null }, icon(name), h('span.grow', tr(label)), waiting[id] ? h('span.faint', String(waiting[id])) : null)),
      h('button.side-page', { type: 'button', onclick: () => this.openSettings() }, icon('settings'), h('span.grow', tr('Settings'))),
      inApp
        ? h('a.side-page', { href: 'vicar-app://settings' }, icon('phone'), h('span.grow', tr('App settings')))
        : h('button.side-page', { type: 'button', onclick: async () => (await post('/api/logout').catch(toastError), location.reload()) }, icon('logout'), h('span.grow', tr('Sign out'))),
    );
  }

  /**
   * After a restart the vault (SSH machines) is locked until the password is
   * entered. Signing in on the web does that; a paired phone opens it by itself,
   * except one paired before phones could: it asks once, here.
   */
  renderLocked() {
    this.locked.hidden = state.unlocked !== false;
    if (this.locked.hidden) return clear(this.locked);
    clear(
      this.locked,
      h('div.row', icon('lock'), h('strong', tr('Machines locked'))),
      h('p', tr('Vicar restarted: your SSH machines come back once you enter the Vicar password. This phone opens them by itself from then on.')),
      h('div.row', h('input.input', { type: 'password', name: 'password', autocomplete: 'current-password', placeholder: tr('Vicar password'), 'aria-label': tr('Vicar password'), required: true }), h('button.btn.primary.small', { type: 'submit' }, tr('Unlock'))),
    );
  }

  async unlock(ev) {
    ev.preventDefault();
    const input = ev.currentTarget.elements.password;
    try {
      await post('/api/unlock', { password: input.value });
      input.value = '';
      await this.onUnlock();
    } catch (err) {
      toast(err.message, { level: 'warn' });
      input.select();
    }
  }
}
