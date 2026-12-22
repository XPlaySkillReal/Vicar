// Ctrl+F: type a few letters of a session or an action, Enter goes there.

import { h, clear, icon } from './dom.js';
import { allSessions, agentName, glyph, sessionTitle, shownStatus, tildify } from './store.js';
import { needing, rank, sessionFields } from './find.js';
import { tr } from './i18n.js';

const SHOWN = 30;
let closeOpen = null;

/** `actions`: [{ title, icon, keys?, run }] */
export function openSwitcher({ navigate, actions }) {
  if (closeOpen) return closeOpen();
  const before = document.activeElement;
  const sessions = allSessions().filter((s) => s.agent && !s.orchestrator);
  const first = needing(sessions);
  const items = [
    ...[...first, ...sessions.filter((s) => !first.includes(s))].map((s) => ({
      title: sessionTitle(s),
      sub: [agentName(s.agent), s.machine.label, tildify(s.cwd)].filter(Boolean).join(' · '),
      fields: sessionFields(s, s.workspace, s.machine),
      mark: h('span.glyph', glyph(s.agent)),
      end: h(`span.dot.${shownStatus(s)}`),
      run: () => navigate(`#/s/${encodeURIComponent(s.id)}`),
    })),
    ...actions.map((a) => ({ ...a, mark: icon(a.icon), end: a.keys ? h('kbd', a.keys) : null })),
  ];
  let found = [];
  let at = 0;
  const list = h('div.sw-list#sw-list', { role: 'listbox' });
  const input = h('input.input', { type: 'text', placeholder: tr('Session or action…'), 'aria-label': tr('Session or action…'), role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'sw-list', autocomplete: 'off', spellcheck: false, oninput: () => ((at = 0), render()) });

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
