// A small menu or panel next to the button that opened it. One at a time; a
// click elsewhere or Escape closes it, and it stays inside the window.

import { h, icon } from './dom.js';

let closeOpen = null;

/** `content(close)` gives what is in it. A second call for the same button closes it. */
export function popover(anchor, content, { cls = '', align = 'start', side = 'bottom', role = 'menu' } = {}) {
  const same = closeOpen?.anchor === anchor;
  closeOpen?.();
  if (same) return null;
  const close = () => {
    if (closeOpen !== close) return;
    closeOpen = null;
    el.remove();
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', close);
    anchor.setAttribute('aria-expanded', 'false');
  };
  close.anchor = anchor;
  const onDown = (ev) => !el.contains(ev.target) && !anchor.contains(ev.target) && close();
  const onKey = (ev) => {
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      close();
      anchor.focus();
      return;
    }
    const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
    if (!step || /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName)) return;
    const items = [...el.querySelectorAll('.menu-item:not(:disabled)')];
    if (!items.length) return;
    ev.preventDefault();
    items[(items.indexOf(document.activeElement) + step + items.length) % items.length].focus();
  };
  const el = h('div.pop', { role });
  if (cls) el.classList.add(cls);
  el.append(...[content(close)].flat(Infinity).filter(Boolean));
  document.body.append(el);
  const a = anchor.getBoundingClientRect();
  const { offsetWidth: w, offsetHeight: height } = el;
  const left = align === 'end' ? a.right - w : a.left;
  el.style.left = `${Math.max(8, Math.min(left, innerWidth - w - 8))}px`;
  const below = innerHeight - a.bottom;
  if (!(side === 'top' && a.top >= height + 12) && (below >= height + 12 || below > a.top)) {
    el.style.top = `${a.bottom + 6}px`;
    el.style.maxHeight = `${below - 14}px`;
  } else {
    el.style.bottom = `${innerHeight - a.top + 6}px`;
    el.style.maxHeight = `${a.top - 14}px`;
  }
  closeOpen = close;
  anchor.setAttribute('aria-expanded', 'true');
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', close);
  return close;
}

/** One line of a menu. `on`: chosen right now. */
export const menuItem = ({ label, note, icon: name, on, danger, disabled, run }) =>
  h(
    `button.menu-item${danger ? '.danger' : ''}`,
    { type: 'button', role: on === undefined ? 'menuitem' : 'menuitemradio', 'aria-checked': on === undefined ? null : String(on), disabled, onclick: run },
    name ? icon(name) : null,
    h('span.menu-text', h('span', label), note ? h('span.menu-note', note) : null),
    on ? icon('check') : null,
  );
export const menuLine = () => h('div.menu-line');
export const menuTitle = (text) => h('div.menu-title', text);
