// Picking a folder on a machine: the projects its threads work in, or any
// other by walking there or typing the path.

import { h, clear, icon } from '../dom.js';
import { get } from '../api.js';
import { menuItem, menuLine, menuTitle, popover } from '../menu.js';
import { allThreads, folderName, projectOf, state, tildify } from '../store.js';
import { tr } from '../i18n.js';

/** The project a folder belongs to, as far as a thread there tells; else the folder. */
export const projectAt = (machine, cwd) => projectOf(allThreads().find((t) => t.machine.id === machine && t.cwd === cwd) ?? { cwd });

/** [{ machine, cwd }] of the threads' projects, the one used last first. */
export function projects(threads = allThreads()) {
  const seen = new Map();
  for (const t of threads) {
    const cwd = projectOf(t);
    const key = `${t.machine.id}\n${cwd}`;
    if (!seen.has(key)) seen.set(key, { machine: t.machine, cwd });
  }
  return [...seen.values()];
}

/** `get()` -> { machine, cwd }, `set({ machine, cwd })`. */
export function folderPicker({ get: now, set }) {
  const el = h('button.project-btn', {
    type: 'button',
    'aria-haspopup': 'menu',
    onclick: () =>
      popover(
        el,
        (close) => {
          const box = h('div.folder-menu');
          const pick = (p) => (close(), set(p));
          const known = () => {
            const list = projects().slice(0, 12);
            const machines = state.fleet.tree.filter((m) => m.status === 'online');
            clear(
              box,
              list.length ? [menuTitle(tr('Projects')), list.map((p) => menuItem({ label: folderName(p.cwd), note: [tildify(p.cwd), machines.length > 1 ? p.machine.label : null].filter(Boolean).join(' · '), icon: 'folder', on: now().machine === p.machine.id && now().cwd === p.cwd, run: () => pick({ machine: p.machine.id, cwd: p.cwd }) })), menuLine()] : null,
              menuTitle(tr('Another folder')),
              machines.map((m) => menuItem({ label: m.label, icon: 'server', run: () => walk(m.id, '~') })),
              machines.length ? null : h('p.menu-empty', tr('No machine is connected.')),
            );
          };
          const walk = async (machine, dir) => {
            const path = h('input.input', { type: 'text', spellcheck: false, autocomplete: 'off', value: dir, 'aria-label': tr('Folder'), onkeydown: (ev) => ev.key === 'Enter' && (ev.preventDefault(), walk(machine, path.value.trim() || '~')) });
            const list = h('div.folder-list', h('p.menu-empty', tr('Loading…')));
            const take = h('button.btn.primary.small', { type: 'button', disabled: true }, tr('Use this folder'));
            clear(box, h('div.folder-head', h('button.icon-btn', { type: 'button', title: tr('Back'), 'aria-label': tr('Back'), onclick: known }, icon('undo')), path, take), list);
            try {
              const r = await get(`/api/machines/${encodeURIComponent(machine)}/folders?dir=${encodeURIComponent(dir)}`);
              if (!list.isConnected) return;
              path.value = r.dir;
              take.disabled = false;
              take.addEventListener('click', () => pick({ machine, cwd: r.dir }));
              clear(list, r.parent && r.parent !== r.dir ? menuItem({ label: '..', icon: 'up', run: () => walk(machine, r.parent) }) : null, r.folders.map((f) => menuItem({ label: f.name, icon: f.repo ? 'branch' : 'folder', run: () => walk(machine, `${r.dir.replace(/\/$/, '')}/${f.name}`) })), r.folders.length ? null : h('p.menu-empty', tr('No folders in here.')));
            } catch (err) {
              if (list.isConnected) clear(list, h('p.menu-empty', err.message));
            }
          };
          known();
          return box;
        },
        { cls: 'wide' },
      ),
  });
  el.update = () => {
    const { machine, cwd } = now();
    const m = state.fleet.tree.find((x) => x.id === machine);
    const root = cwd && projectAt(machine, cwd);
    // In a folder of a project: both, for this is where the agent starts.
    clear(el, icon('folder'), h('span', { title: cwd }, cwd ? folderName(root) : tr('Choose a folder')), root !== cwd ? h('span.faint', folderName(cwd)) : null, m && state.fleet.tree.length > 1 ? h('span.faint', m.label) : null, icon('chevron'));
  };
  el.update();
  return el;
}
