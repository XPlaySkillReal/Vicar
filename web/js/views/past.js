// Conversations with an agent from outside of Vicar (its terminal, another
// app): pick one and go on with it as a thread.

import { h, clear, icon, timeAgo } from '../dom.js';
import { get, post } from '../api.js';
import { byPlace } from '../find.js';
import { dialog } from '../dialog.js';
import { state, tildify } from '../store.js';
import { toastError } from '../toast.js';
import { agentBadge } from './parts.js';
import { tr } from '../i18n.js';

const SHOWN = 100; // the newest; the rest by searching

/** `machine`: the only one looked at first (default: all); `navigate(hash)` opens the thread. */
export function askPast({ machine = '', navigate }) {
  const machines = state.fleet.tree.filter((m) => m.status === 'online' && m.kind !== 'remote');
  let at = machines.some((m) => m.id === machine) ? machine : '';
  let items = [];
  let failed = [];
  let loading = true;
  let busy = false;
  const list = h('div.past-list', { 'aria-live': 'polite' });
  const search = h('input.input#past-search', { type: 'search', placeholder: tr('Search by title or folder'), 'aria-label': tr('Search by title or folder'), oninput: () => draw() });
  const where = h('select.input', { 'aria-label': tr('Machine'), onchange: () => ((at = where.value), draw()) }, h('option', { value: '', selected: !at }, tr('All machines')), machines.map((m) => h('option', { value: m.id, selected: m.id === at }, m.label)));

  const found = () => {
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    return items.filter((s) => (!at || s.machine.id === at) && words.every((w) => `${s.title} ${s.project ?? ''} ${s.cwd} ${s.branch ?? ''} ${s.machine.label}`.toLowerCase().includes(w)));
  };

  const row = (s) => h('button.past-row', { type: 'button', disabled: busy, onclick: () => open(s) }, agentBadge(s.agent), h('span.row-text', h('span.row-title', s.title || tildify(s.cwd)), s.branch ? h('span.row-sub', s.branch) : null), h('span.when', timeAgo(s.at)));

  function draw() {
    const now = found();
    const there = items.some((s) => !at || s.machine.id === at);
    clear(
      list,
      failed.filter((f) => !at || f.machine.id === at).map((f) => h('p.menu-empty', `${f.machine.label}: ${f.message}`)),
      byPlace(now.slice(0, SHOWN)).map(({ machine: m, folders }) =>
        h('section', { 'aria-label': m.label }, h('h3.side-server', m.label), folders.map((f) => h('div', { role: 'group', 'aria-label': f.name }, h('h4.side-folder', { title: f.cwd }, icon('folder'), h('span', tildify(f.cwd))), f.items.map(row)))),
      ),
      now.length > SHOWN ? h('p.menu-empty', tr('… and {n} more. Search to find them.', { n: now.length - SHOWN })) : null,
      loading ? h('p.menu-empty', tr('Loading…')) : now.length ? null : h('p.menu-empty', there ? tr('Nothing found.') : tr('There are no conversations from outside of Vicar here.')),
    );
  }

  /** Each server's list shows as soon as it is there. */
  async function load() {
    draw();
    await Promise.all(
      machines.map(async (m) => {
        try {
          const got = (await get(`/api/machines/${encodeURIComponent(m.id)}/past`)).items;
          items = [...items, ...got.map((s) => ({ ...s, machine: m }))].sort((a, b) => b.at - a.at);
        } catch (err) {
          failed.push({ machine: m, message: err.message });
        }
        draw();
      }),
    );
    loading = false;
    draw();
  }

  async function open({ machine: m, agent, session }) {
    if (busy) return;
    busy = true;
    draw();
    try {
      const { thread } = await post(`/api/machines/${encodeURIComponent(m.id)}/past`, { agent, session });
      close();
      navigate(`#/t/${encodeURIComponent(thread)}`);
    } catch (err) {
      busy = false;
      draw();
      toastError(err);
    }
  }

  const close = dialog(
    tr('Continue an earlier conversation'),
    [h('p.hint', tr('What you talked about with Claude Code or Codex in a terminal or another app. It goes on here with everything it knows; end it there first, so that only one of the two works.')), h('div.past-bar', search, machines.length > 1 ? where : null), list],
    { submit: null, onSubmit: () => Promise.reject(new Error(tr('Pick a conversation from the list.'))) },
  );
  if (machines.length) load();
  else clear(list, h('p.menu-empty', tr('No machine is connected.')));
}
