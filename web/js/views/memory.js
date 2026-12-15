import { h, clear, icon, timeAgo } from '../dom.js';
import { get, post, put, del } from '../api.js';
import { state, on } from '../store.js';
import { saveSettings } from '../main.js';
import { toast } from '../toast.js';

const KIND_LABEL = { preference: 'Preference', rule: 'Rule', note: 'Note', playbook: 'Playbook' };
const OP_LABEL = { add: 'added', update: 'changed', archive: 'archived', remove: 'deleted', undo: 'undid', promote: 'promoted', demote: 'moved to notes' };

export class MemoryView {
  constructor(ctx) {
    this.ctx = ctx;
    this.data = null;
    this.body = h('div.page-inner');
    this.mode = h('div.segmented');
    const topbar = h(
      'header.topbar',
      h('button.icon-btn.menu-btn', { onclick: ctx.toggleDrawer, 'aria-label': 'Menu' }, icon('menu')),
      h('div.grow', h('h1', 'Memory'), h('div.sub', 'What Vicar knows about you, your projects and how you like things done.')),
      h('span.faint', { style: { fontSize: '13px' } }, 'Self-improvement'),
      this.mode,
      h('button.btn.small', { onclick: () => this.reflect() }, icon('refresh'), 'Reflect now'),
    );
    this.el = h('section.main', { style: { flex: 1, minHeight: 0 } }, topbar, h('div.page', this.body));
    this.unsubs = [on('memory', () => this.load()), on('settings', () => this.renderMode())];
    this.renderMode();
    this.load();
  }

  destroy() {
    this.unsubs.forEach((u) => u());
  }

  renderMode() {
    const cur = state.settings.memory.enabled === false ? 'off' : state.settings.memory.reflection;
    const pick = (v) => saveSettings({ memory: { enabled: true, reflection: v } });
    const opt = (v, label, title) => h('button', { class: cur === v ? 'on' : '', onclick: () => pick(v), title }, label);
    clear(
      this.mode,
      opt('auto', 'Automatic', 'Vicar learns on its own from corrections and repeated workflows; everything is listed below and can be undone.'),
      opt('propose', 'Ask first', 'Vicar proposes what to remember; you approve it here.'),
      opt('off', 'Off', 'Vicar only remembers what you tell it to.'),
    );
  }

  async load() {
    try {
      this.data = await get('/api/memory');
      this.render();
    } catch (err) {
      clear(this.body, h('p', err.message));
    }
  }

  async reflect() {
    try {
      const res = await post('/api/memory/reflect');
      toast(res?.applied?.length ? `Reflection made ${res.applied.length} change(s).` : res?.skipped ? `Nothing to do: ${res.skipped}.` : 'Nothing new to learn right now.');
      this.load();
    } catch (err) {
      toast(err.message, { level: 'warn' });
    }
  }

  render() {
    const items = this.data.items;
    const proposed = items.filter((i) => i.status === 'proposed');
    const live = items.filter((i) => i.status === 'active' || i.status === 'candidate');
    const core = live.filter((i) => i.kind === 'preference' || i.kind === 'rule');
    const playbooks = live.filter((i) => i.kind === 'playbook');
    const notes = live.filter((i) => i.kind === 'note');
    const archived = items.filter((i) => i.status === 'archived').slice(-20).reverse();

    clear(
      this.body,
      proposed.length
        ? h('div.section', h('h2', 'Waiting for your approval'), h('p', 'Vicar noticed these and would like to remember them.'), proposed.map((i) => this.itemEl(i, { proposed: true })))
        : null,
      h(
        'div.section',
        h('h2', 'Preferences and rules'),
        h('p', 'Always in mind. Kept short on purpose, so every conversation stays cheap.'),
        core.length ? core.map((i) => this.itemEl(i)) : h('p.faint', 'Nothing yet. Say “remember that I…” or correct Vicar, and it learns.'),
        this.addForm(),
      ),
      h('div.section', h('h2', 'Playbooks'), h('p', 'Step-by-step workflows Vicar picked up. Pulled in only when a request matches.'), playbooks.length ? playbooks.map((i) => this.itemEl(i)) : h('p.faint', 'None yet.')),
      h('div.section', h('h2', 'Notes'), h('p', 'Facts Vicar looks up when they are relevant.'), notes.length ? notes.map((i) => this.itemEl(i)) : h('p.faint', 'None yet.')),
      this.projectsEl(),
      this.ledgerEl(),
      archived.length ? h('div.section', h('h2', 'Archived'), h('p', 'Unused or unhelpful items fade out here. Restore any of them.'), archived.map((i) => this.itemEl(i, { archived: true }))) : null,
    );
  }

  itemEl(i, { proposed = false, archived = false } = {}) {
    const text = i.kind === 'playbook' ? i.title : i.text;
    const meta = [
      h('span.badge' + (i.kind === 'rule' ? '.accent' : ''), KIND_LABEL[i.kind] ?? i.kind),
      i.source && i.source !== 'user' ? h('span.badge', i.source === 'reflection' ? 'learned' : i.source) : null,
      i.status === 'candidate' ? h('span.badge.warn', { title: 'Promoted once it proves helpful' }, 'on trial') : null,
      i.pinned ? h('span.badge.accent', 'pinned') : null,
      i.helped ? h('span.badge.ok', `helped ${i.helped}×`) : null,
      i.hurt ? h('span.badge.bad', `hurt ${i.hurt}×`) : null,
      h('span.faint', { style: { fontSize: '12px' } }, timeAgo(i.updatedAt)),
    ];
    const act = (title, name, fn) => h('button.icon-btn', { title, 'aria-label': title, onclick: fn }, icon(name));
    const actions = proposed
      ? [h('button.btn.small.primary', { onclick: () => this.patch(i.id, { status: 'active' }) }, 'Keep'), h('button.btn.small', { onclick: () => this.remove(i.id) }, 'Dismiss')]
      : archived
        ? [h('button.btn.small', { onclick: () => this.patch(i.id, { status: 'active' }) }, 'Restore'), act('Delete', 'trash', () => this.remove(i.id))]
        : [
            act(i.pinned ? 'Unpin' : 'Pin (never fades)', 'pin', () => this.patch(i.id, { pinned: !i.pinned })),
            act('Edit', 'edit', () => this.edit(i)),
            act('Delete', 'trash', () => this.remove(i.id)),
          ];
    return h(
      'div.mem-item',
      h(
        'div.body',
        h('div', text),
        i.kind === 'playbook' && i.when ? h('div.faint', { style: { fontSize: '13px' } }, `When: ${i.when}`) : null,
        i.kind === 'playbook' && i.steps ? h('div.steps', i.steps) : null,
        h('div.meta', meta),
      ),
      h('div.actions', actions),
    );
  }

  addForm() {
    const kind = h('select.input', { style: { width: '150px' } }, h('option', { value: 'preference' }, 'Preference'), h('option', { value: 'rule' }, 'Rule'), h('option', { value: 'note' }, 'Note'));
    const text = h('input.input', { placeholder: 'e.g. Use pnpm, not npm, in all my JavaScript projects.', maxLength: 300 });
    return h(
      'form.row',
      {
        style: { marginTop: '12px' },
        onsubmit: async (ev) => {
          ev.preventDefault();
          if (!text.value.trim()) return;
          try {
            await post('/api/memory', { kind: kind.value, text: text.value.trim() });
            text.value = '';
            this.load();
          } catch (err) {
            toast(err.message, { level: 'warn' });
          }
        },
      },
      kind,
      h('div.grow', text),
      h('button.btn', { type: 'submit' }, icon('plus'), 'Add'),
    );
  }

  projectsEl() {
    const ps = this.data.projects;
    return h(
      'div.section',
      h('h2', 'Known projects'),
      h('p', 'Learned from your sessions, so you can say “the shop project” instead of a path.'),
      ps.length
        ? h(
            'table.table',
            h('thead', h('tr', h('th', 'Project'), h('th', 'Where'), h('th', 'Agents'), h('th', 'Last seen'), h('th', ''))),
            h(
              'tbody',
              ps.slice(0, 40).map((p) =>
                h(
                  'tr',
                  h('td', p.name),
                  h('td.mono', { style: { fontSize: '12px' } }, `${p.machine ?? ''}:${p.cwd}`),
                  h('td', Object.keys(p.agents ?? {}).join(', ')),
                  h('td.faint', p.lastSeen ? timeAgo(p.lastSeen) : ''),
                  h(
                    'td',
                    h('button.icon-btn', {
                      title: 'Forget project',
                      onclick: async () => {
                        await del(`/api/memory/projects/${encodeURIComponent(p.key)}`);
                        this.load();
                      },
                    }, icon('trash')),
                  ),
                ),
              ),
            ),
          )
        : h('p.faint', 'None yet. They appear as soon as agents run in project folders.'),
    );
  }

  ledgerEl() {
    const entries = this.data.ledger.filter((e) => e.op !== 'touch').slice(0, 25);
    return h(
      'div.section',
      h('h2', 'Recent changes'),
      h('p', 'Every change to memory, by you or by Vicar. Undo anything Vicar did.'),
      entries.length
        ? h(
            'div.ledger',
            entries.map((e) => {
              const it = e.after ?? e.before ?? {};
              const what = it.text ?? it.title ?? e.itemId ?? '';
              return h(
                'div.l',
                h('span.faint', timeAgo(e.ts)),
                h('span', h('strong', e.actor === 'user' ? 'You ' : e.actor === 'reflection' ? 'Vicar (reflection) ' : 'Vicar '), `${OP_LABEL[e.op] ?? e.op}: `, what, e.reason ? h('span.faint', ` — ${e.reason}`) : null),
                e.op !== 'undo' && e.actor !== 'user'
                  ? h('button.btn.small.ghost', {
                      onclick: async () => {
                        try {
                          await post('/api/memory/undo', { ledgerId: e.id });
                          this.load();
                        } catch (err) {
                          toast(err.message, { level: 'warn' });
                        }
                      },
                    }, icon('undo'), 'Undo')
                  : h('span'),
              );
            }),
          )
        : h('p.faint', 'No changes yet.'),
    );
  }

  async patch(id, body) {
    try {
      await put(`/api/memory/${id}`, body);
      this.load();
    } catch (err) {
      toast(err.message, { level: 'warn' });
    }
  }

  async remove(id) {
    try {
      await del(`/api/memory/${id}`);
      this.load();
    } catch (err) {
      toast(err.message, { level: 'warn' });
    }
  }

  edit(i) {
    const isPb = i.kind === 'playbook';
    const fields = isPb
      ? {
          title: h('input.input', { value: i.title ?? '' }),
          when: h('input.input', { value: i.when ?? '' }),
          steps: h('textarea.input', { rows: 6 }, i.steps ?? ''),
        }
      : { text: h('textarea.input', { rows: 3 }, i.text ?? '') };
    const close = () => backdrop.remove();
    const backdrop = h(
      'div.modal-backdrop',
      { onclick: (ev) => ev.target === backdrop && close() },
      h(
        'form.dialog',
        {
          onsubmit: async (ev) => {
            ev.preventDefault();
            const body = Object.fromEntries(Object.entries(fields).map(([k, el]) => [k, el.value]));
            await this.patch(i.id, body);
            close();
          },
        },
        h('h4', `Edit ${KIND_LABEL[i.kind]?.toLowerCase() ?? 'item'}`),
        Object.entries(fields).map(([k, el]) => h('div.field', h('label', k === 'when' ? 'When it applies' : k[0].toUpperCase() + k.slice(1)), el)),
        h('div.row', h('span.grow'), h('button.btn', { type: 'button', onclick: close }, 'Cancel'), h('button.btn.primary', { type: 'submit' }, 'Save')),
      ),
    );
    document.body.append(backdrop);
    Object.values(fields)[0].focus();
  }
}
