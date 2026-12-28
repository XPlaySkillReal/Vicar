// Renaming and deleting a thread. Own dialogs: the phone app's web view shows
// no confirm().

import { h } from '../dom.js';
import { del, get, put } from '../api.js';
import { dialog } from '../dialog.js';
import { findThread, state, threadTitle } from '../store.js';
import { toast } from '../toast.js';
import { tr } from '../i18n.js';

const url = (id) => `/api/threads/${encodeURIComponent(id)}`;

export function askRenameThread(id) {
  const t = findThread(id);
  if (!t) return;
  const input = h('input.input#th-title', { maxLength: 80, required: true, autocomplete: 'off', value: threadTitle(t) });
  dialog(tr('Rename thread'), h('div.field', h('label', { for: 'th-title' }, tr('Title')), input), { onSubmit: () => put(url(id), { title: input.value.trim() }) });
  input.select();
}

export function askDeleteThread(id) {
  const t = findThread(id);
  if (!t) return;
  const title = threadTitle(t);
  const keep = h('input', { type: 'checkbox' });
  const copy = h('div', { hidden: true });
  // Its own copy of the project, if it has one: what becomes of it.
  if (t.copy) {
    get(`${url(id)}/worktree`)
      .then(({ worktree: w }) => {
        if (!w) return;
        copy.hidden = false;
        copy.append(
          h('p', w.dirty ? tr('Its copy of the project has changes or files that are nowhere else, so it stays: {path}', { path: w.path }) : w.commits ? tr('Its copy of the project is removed. Commits in it: {n}. They stay on the branch {branch}, unless they are merged already.', { n: w.commits, branch: w.branch }) : tr('Its copy of the project is removed, nothing was changed in it.')),
          w.dirty ? '' : h('label.switch', keep, tr('Keep the copy')),
        );
      })
      .catch(() => {});
  }
  dialog(
    tr('Delete “{name}”?', { name: title }),
    [t.status !== 'idle' ? h('p.close-warn', tr('The agent is still working. What it is doing now stops.')) : null, t.queue.length ? h('p.close-warn', tr('{n} waiting messages are not sent.', { n: t.queue.length })) : null, h('p', tr('The conversation is deleted for good. Files the agent changed stay as they are.')), copy],
    {
      submit: tr('Delete thread'),
      danger: true,
      onSubmit: async () => {
        const { note } = await del(`${url(id)}${keep.checked ? '?keep=1' : ''}`);
        toast([tr('“{name}” is deleted.', { name: title }), note].filter(Boolean).join(' '), { timeout: note ? 8000 : 3000 });
        if (state.view.id === id) location.hash = '#/';
      },
    },
  );
}
