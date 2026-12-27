// Conversations with an agent from outside of Vicar (its terminal, another
// app): pick one and go on with it as a thread.

import { h, clear, timeAgo } from '../dom.js';
import { get, post } from '../api.js';
import { dialog } from '../dialog.js';
import { state, tildify } from '../store.js';
import { toastError } from '../toast.js';
import { agentBadge } from './parts.js';
import { tr } from '../i18n.js';

/** `machine`: the one looked at first; `navigate(hash)` opens the thread. */
export function askPast({ machine, navigate }) {
  const machines = state.fleet.tree.filter((m) => m.status === 'online' && m.kind !== 'remote');
  let at = machines.some((m) => m.id === machine) ? machine : machines[0]?.id;
  let items = [];
  let busy = false;
  const list = h('div.past-list', { 'aria-live': 'polite' });
  const search = h('input.input#past-search', { type: 'search', placeholder: tr('Search by title or folder'), 'aria-label': tr('Search by title or folder'), oninput: () => draw() });
  const where = h('select.input', { 'aria-label': tr('Machine'), onchange: () => ((at = where.value), load()) }, machines.map((m) => h('option', { value: m.id, selected: m.id === at }, m.label)));

  const found = () => {
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    return items.filter((s) => words.every((w) => `${s.title} ${s.cwd} ${s.branch ?? ''}`.toLowerCase().includes(w)));
  };
  const note = (text) => clear(list, h('p.menu-empty', text));

  function draw() {
    const now = found();
    if (!now.length) return note(items.length ? tr('Nothing found.') : tr('There are no conversations from outside of Vicar here.'));
    clear(
      list,
      now.slice(0, 100).map((s) =>
        h('button.past-row', { type: 'button', disabled: busy, onclick: () => open(s) }, agentBadge(s.agent), h('span.row-text', h('span.row-title', s.title || tildify(s.cwd)), h('span.row-sub', [tildify(s.cwd), s.branch].filter(Boolean).join(' · '))), h('span.when', timeAgo(s.at))),
      ),
      now.length > 100 ? h('p.menu-empty', tr('… and {n} more. Search to find them.', { n: now.length - 100 })) : null,
    );
  }

  async function load() {
    const id = at;
    note(tr('Loading…'));
    try {
      const got = (await get(`/api/machines/${encodeURIComponent(id)}/past`)).items;
      if (id !== at) return;
      items = got;
      draw();
    } catch (err) {
      if (id === at) note(err.message);
    }
  }

  async function open({ agent, session }) {
    if (busy) return;
    busy = true;
    draw();
    try {
      const { thread } = await post(`/api/machines/${encodeURIComponent(at)}/past`, { agent, session });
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
  if (at) load();
  else note(tr('No machine is connected.'));
}
