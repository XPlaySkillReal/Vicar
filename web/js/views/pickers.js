// The choices below a message box: agent and model, how much it may do by
// itself, and whether it plans first.

import { h, clear, icon } from '../dom.js';
import { menuItem, menuLine, menuTitle, popover } from '../menu.js';
import { agentName } from '../store.js';
import { agentBadge } from './parts.js';
import { tr } from '../i18n.js';

export const MODES = {
  ask: { label: 'Supervised', note: 'Asks before commands and changes', icon: 'lock' },
  edits: { label: 'Accept edits', note: 'Changes files by itself, asks before commands', icon: 'edit' },
  auto: { label: 'Auto', note: 'Decides by itself and asks when it looks risky', icon: 'shield' },
  full: { label: 'Full access', note: 'Never asks, everything is allowed', icon: 'alert' },
};

const EFFORT = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Maximum', minimal: 'Minimal', none: 'None' };
export const effortLabel = (e) => tr(EFFORT[e] ?? e);

const chip = (label, run, cls = '') => h(`button.chip${cls}`, { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', title: label, onclick: (ev) => run(ev.currentTarget) });

/**
 * Agent, model and effort in one menu.
 * `get()` -> { agents: [info], agent, model, effort }, `set(patch)`.
 * With `locked` the agent stays: a thread belongs to one.
 */
export function modelPicker({ get, set, locked = false }) {
  const el = chip(tr('Model'), (anchor) => {
    let shown = get().agent;
    const close = popover(anchor, (shut) => {
      const box = h('div.model-menu');
      const draw = () => {
        const { agents, agent, model, effort } = get();
        const info = agents.find((a) => a.id === shown);
        const chosen = shown === agent ? (info?.models.find((m) => m.id === (model || '')) ?? null) : null;
        const pick = (patch) => (set(patch), draw());
        clear(
          box,
          locked
            ? null
            : h(
                'div.agent-tabs',
                { role: 'tablist' },
                agents.map((a) =>
                  h(`button.agent-tab${a.id === shown ? '.on' : ''}`, { type: 'button', role: 'tab', 'aria-selected': String(a.id === shown), title: a.label, onclick: () => ((shown = a.id), usable(a) && a.id !== agent ? pick({ agent: a.id, model: '', effort: '' }) : draw()) }, agentBadge(a.id), h('span', a.label)),
                ),
              ),
          !info
            ? h('p.menu-empty', tr('Loading…'))
            : !info.installed
              ? h('p.menu-empty', tr('{agent} is not installed on this machine.', { agent: info.label }))
              : info.signedIn === false
                ? h('p.menu-empty', tr('{agent} is not signed in there. In a terminal on that machine:', { agent: info.label }), h('code', info.login))
                : [
                    menuTitle(tr('Model')),
                    (info.models.length ? info.models : [{ id: '', label: tr('The agent’s default') }]).map((m) => menuItem({ label: m.label, note: m.note, on: shown === agent && (model || '') === m.id, run: () => pick({ agent: shown, model: m.id, effort: m.efforts?.includes(effort) ? effort : '' }) })),
                    chosen?.efforts?.length ? [menuLine(), menuTitle(tr('Effort')), h('div.effort-row', ['', ...chosen.efforts].map((e) => h(`button.effort${(effort || '') === e ? '.on' : ''}`, { type: 'button', 'aria-pressed': String((effort || '') === e), onclick: () => pick({ effort: e }) }, e ? effortLabel(e) : tr('Default'))))] : null,
                  ],
        );
      };
      draw();
      el.redrawMenu = () => box.isConnected && draw();
      void shut;
      return box;
    }, { cls: 'wide' });
    void close;
  });
  el.update = () => {
    const { agents, agent, model, effort } = get();
    const m = agents.find((a) => a.id === agent)?.models.find((x) => x.id === (model || ''));
    const label = m?.label?.replace(/^Default \(recommended\)$/i, agentName(agent)) || model || agentName(agent);
    clear(el, agentBadge(agent), h('span.chip-text', label), effort ? h('span.chip-sub', effortLabel(effort)) : null, icon('chevron'));
    el.redrawMenu?.();
  };
  el.update();
  return el;
}

const usable = (a) => a.installed && a.signedIn !== false;

/** `get()` -> { mode, modes: [ids], auto }, `set(mode)`. */
export function modePicker({ get, set }) {
  const el = chip(tr('What it may do by itself'), (anchor) =>
    popover(anchor, (close) => [
      menuTitle(tr('What it may do by itself')),
      get().modes.map((id) => menuItem({ ...MODES[id], label: tr(MODES[id].label), note: tr(MODES[id].note), on: get().mode === id, run: () => (close(), set(id)) })),
    ]),
  );
  el.update = () => {
    const m = MODES[get().mode] ?? MODES.auto;
    clear(el, icon(m.icon), h('span.chip-text', tr(m.label)), icon('chevron'));
  };
  el.update();
  return el;
}

/** Plan first, then build: a switch. */
export function planToggle({ get, set }) {
  const el = h('button.chip.toggle-chip', { type: 'button', title: tr('It works out a plan and changes nothing until you say so (Shift+Tab)'), onclick: () => set(!get()) }, icon('tasks'), h('span.chip-text', tr('Plan')));
  el.update = () => {
    el.classList.toggle('on', get());
    el.setAttribute('aria-pressed', String(get()));
  };
  el.update();
  return el;
}
