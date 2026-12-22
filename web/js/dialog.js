// A small form over the page: title, body, Cancel and one action. It stays
// open when the action fails. Esc and a click beside it close it.

import { h } from './dom.js';
import { toastError } from './toast.js';
import { tr } from './i18n.js';

export function dialog(title, body, { submit = tr('Save'), onSubmit, danger = false }) {
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (ev) => {
    if (ev.key !== 'Escape') return;
    ev.stopPropagation(); // Esc also stops the orchestrator's voice
    close();
  };
  const go = h(`button.btn${danger ? '' : '.primary'}`, { type: 'submit' }, submit);
  const form = h(
    'form.dialog.wide',
    {
      role: 'dialog',
      'aria-label': title,
      onsubmit: async (ev) => {
        ev.preventDefault();
        go.disabled = true;
        try {
          await onSubmit();
          close();
        } catch (err) {
          go.disabled = false;
          toastError(err);
        }
      },
    },
    h('h4', title),
    body,
    h('div.row', h('span.grow'), h('button.btn', { type: 'button', onclick: close }, tr('Cancel')), go),
  );
  const backdrop = h('div.modal-backdrop', { onclick: (ev) => ev.target === backdrop && close() }, form);
  document.addEventListener('keydown', onKey, true);
  document.body.append(backdrop);
  (form.querySelector('textarea, input') ?? go).focus();
  return close;
}
