import { h, icon } from './dom.js';

let box = null;

export function toast(text, { level = 'info', kicker = null, action = null, timeout = 6000 } = {}) {
  if (!box) {
    box = h('div.toasts', { role: 'status', 'aria-live': 'polite' });
    document.body.append(box);
  }
  const close = () => el.remove();
  const el = h(
    `div.toast.${level}`,
    h('div', kicker ? h('div.k', kicker) : null, h('div', text)),
    h(
      'div.row',
      action ? h('button.btn.small', { onclick: () => (action.run(), close()) }, action.label) : null,
      h('button.icon-btn', { onclick: close, 'aria-label': 'Dismiss' }, icon('close')),
    ),
  );
  box.append(el);
  while (box.children.length > 4) box.firstChild.remove();
  if (timeout) setTimeout(close, timeout);
  return close;
}

export function toastError(err) {
  toast(err.message, { level: 'warn' });
}
