// Closing a session yourself, from its header or the sidebar, after a look at
// what that ends. An own dialog: the phone app's web view shows no confirm().

import { h, icon } from '../dom.js';
import { del, get } from '../api.js';
import { state, findSession, sessionTitle } from '../store.js';
import { toast, toastError } from '../toast.js';
import { tr } from '../i18n.js';

export function askCloseSession(id) {
  const s = findSession(id);
  if (!s || document.querySelector('.close-dialog')) return;
  const title = sessionTitle(s);
  const waiting = state.later.filter((i) => i.sessionId === id).length;
  const back = document.activeElement;
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    backdrop.remove();
    if (back?.isConnected) back.focus();
  };
  const onKey = (ev) => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    ev.stopPropagation(); // Esc also stops the orchestrator
    close();
  };
  // Its own copy of the project, if it has one: what becomes of it.
  const copy = h('div.close-copy', { hidden: true });
  const keep = h('input', { type: 'checkbox' });
  get(`/api/sessions/${encodeURIComponent(id)}/worktree`)
    .then(({ worktree: w }) => {
      if (!w) return;
      copy.hidden = false;
      copy.append(
        h('p', w.dirty ? tr('Its copy of the project has changes that are not committed, so it stays: {path}', { path: w.path }) : w.commits ? tr('Its copy of the project is removed. Commits in it: {n}. They stay on the branch {branch}, unless they are merged already.', { n: w.commits, branch: w.branch }) : tr('Its copy of the project is removed, nothing was changed in it.')),
        w.dirty ? '' : h('label.switch', keep, tr('Keep the copy')),
      );
    })
    .catch(() => {});
  const yes = h('button.btn.danger', { type: 'submit' }, icon('trash'), tr('Delete session'));
  const no = h('button.btn', { type: 'button', onclick: close }, tr('Cancel'));
  const form = h(
    'form.dialog.close-dialog',
    {
      role: 'alertdialog',
      'aria-label': tr('Delete “{name}”?', { name: title }),
      onsubmit: async (ev) => {
        ev.preventDefault();
        yes.disabled = true;
        try {
          const { note } = await del(`/api/sessions/${encodeURIComponent(id)}${keep.checked ? '?keep=1' : ''}`);
          close();
          toast([tr('“{name}” is closed.', { name: title }), note].filter(Boolean).join(' '), { timeout: note ? 8000 : 3000 });
          if (state.view.kind === 'session' && state.view.id === id) location.hash = '#/';
        } catch (err) {
          yes.disabled = false;
          toastError(err);
        }
      },
    },
    h('h4', tr('Delete “{name}”?', { name: title })),
    s.status === 'working' ? h('p.close-warn', tr('It is still working. What it is doing now stops.')) : null,
    s.status === 'blocked' ? h('p.close-warn', tr('It is waiting for your answer.')) : null,
    waiting ? h('p.close-warn', tr('{n} waiting messages are not sent.', { n: waiting })) : null,
    h('p', s.agent ? tr('This ends the agent and closes its terminal on {machine}. Files it changed stay as they are.', { machine: s.machine.label }) : tr('This closes the terminal on {machine} and ends what runs in it.', { machine: s.machine.label })),
    copy,
    h('div.row', h('span.grow'), no, yes),
  );
  const backdrop = h('div.modal-backdrop', { onclick: (ev) => ev.target === backdrop && close() }, form);
  document.addEventListener('keydown', onKey, true);
  document.body.append(backdrop);
  no.focus();
}
