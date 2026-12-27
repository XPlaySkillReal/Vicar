// A small form over the page: title, body, Cancel and one action. It stays
// open when the action fails. Esc and a click beside it close it.

import { h } from './dom.js';
import { toastError } from './toast.js';
import { onPasswordNeeded, post } from './api.js';
import { tr } from './i18n.js';

export function dialog(title, body, { submit = tr('Save'), cancel = tr('Cancel'), onSubmit, onClose, danger = false }) {
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
    onClose?.();
  };
  const onKey = (ev) => {
    if (ev.key !== 'Escape') return;
    ev.stopPropagation(); // Esc also stops the orchestrator's voice
    close();
  };
  const go = h(`button.btn${danger ? '' : '.primary'}`, { type: 'submit', hidden: !submit }, submit);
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
    h('div.row', h('span.grow'), h('button.btn', { type: 'button', onclick: close }, cancel), go),
  );
  const backdrop = h('div.modal-backdrop', { onclick: (ev) => ev.target === backdrop && close() }, form);
  document.addEventListener('keydown', onKey, true);
  document.body.append(backdrop);
  (form.querySelector('textarea, input') ?? go).focus();
  return close;
}

/** For changes the server wants the password for again (api.js). */
onPasswordNeeded(
  () =>
    new Promise((resolve) => {
      let ok = false;
      const password = h('input.input#pw-again', { type: 'password', autocomplete: 'current-password', required: true });
      dialog(tr('Is that you?'), h('div', h('p', tr('This change touches what protects you, so Vicar asks for your password again.')), h('div.field', h('label', { for: 'pw-again' }, tr('Password')), password)), {
        submit: tr('Go on'),
        onSubmit: async () => {
          await post('/api/verify', { password: password.value });
          ok = true;
        },
        onClose: () => resolve(ok),
      });
    }),
);
