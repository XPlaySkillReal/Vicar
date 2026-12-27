// Ctrl+F: type a few letters of a thread or an action, Enter goes there.

import { h, clear, icon } from './dom.js';
import { allThreads, agentName, folderName, threadState, threadTitle } from './store.js';
import { needing, rank, threadFields } from './find.js';
import { agentBadge } from './views/parts.js';
import { tr } from './i18n.js';

const SHOWN = 30;
let closeOpen = null;

/** `actions`: [{ title, icon, keys?, run }] */
export function openSwitcher({ navigate, actions }) {
  if (closeOpen) return closeOpen();
  const before = document.activeElement;
  const threads = allThreads();
  const first = needing(threads);
  const items = [
    ...[...first, ...threads.filter((t) => !first.includes(t))].map((t) => ({
      title: threadTitle(t),
      sub: [folderName(t.cwd), agentName(t.agent), t.machine.label].filter(Boolean).join(' · '),
      fields: threadFields(t),
      mark: agentBadge(t.agent),
      end: h(`span.dot.${threadState(t)}`),
      run: () => navigate(`#/t/${encodeURIComponent(t.id)}`),
    })),
    ...actions.map((a) => ({ ...a, mark: icon(a.icon), end: a.keys ? h('kbd', a.keys) : null })),
  ];
  let found = [];
  let at = 0;
  const list = h('div.sw-list#sw-list', { role: 'listbox' });
  const input = h('input.input', { type: 'text', placeholder: tr('Thread or action…'), 'aria-label': tr('Thread or action…'), role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'sw-list', autocomplete: 'off', spellcheck: false, oninput: () => ((at = 0), render()) });

  const close = (restore = true) => {
    closeOpen = null;
    backdrop.remove();
    if (restore) before?.focus?.();
  };
  const pick = (it) => {
    if (!it) return;
    close(false);
    it.run();
  };
  const mark = () => {
    [...list.children].forEach((el, i) => el.setAttribute('aria-selected', String(i === at)));
    const el = list.children[at];
    if (found.length) input.setAttribute('aria-activedescendant', el.id);
    el?.scrollIntoView?.({ block: 'nearest' });
  };
  function render() {
    found = rank(input.value, items).slice(0, SHOWN);
    clear(
      list,
      found.length
        ? found.map((it, i) =>
            h(
              `div.sw-item#sw-${i}`,
              { role: 'option', onclick: () => pick(it), onpointermove: () => at !== i && ((at = i), mark()) },
              it.mark,
              h('span.sw-text', h('span.sw-title', it.title), it.sub ? h('span.sw-sub', it.sub) : null),
              it.end,
            ),
          )
        : h('p.faint', tr('Nothing found.')),
    );
    mark();
  }
  const backdrop = h(
    'div.modal-backdrop.sw-backdrop',
    {
      onclick: (ev) => ev.target === backdrop && close(),
      onkeydown: (ev) => {
        if (ev.isComposing) return;
        const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
        if (step && found.length) {
          at = (at + step + found.length) % found.length;
          mark();
        } else if (ev.key === 'Enter') pick(found[at]);
        else if (ev.key === 'Escape') close();
        else if (ev.key !== 'Tab') return;
        ev.preventDefault();
        ev.stopPropagation();
      },
    },
    h('div.sw', { role: 'dialog', 'aria-label': tr('Go to') }, input, list),
  );
  closeOpen = close;
  document.body.append(backdrop);
  render();
  input.focus();
}
