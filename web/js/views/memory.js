import { h, clear, icon, timeAgo, debounce } from '../dom.js';
import { get, post, put, del } from '../api.js';
import { state, on } from '../store.js';
import { saveSettings } from '../main.js';
import { toast, toastError } from '../toast.js';
import { dialog } from '../dialog.js';
import { tr } from '../i18n.js';

const KIND_LABEL = { preference: 'Preference', rule: 'Rule', fact: 'Fact', note: 'Note', playbook: 'Playbook' };
const OP_LABEL = { add: 'added', update: 'changed', delete: 'deleted', undo: 'undid' };

export class MemoryView {
  constructor(ctx) {
    this.ctx = ctx;
    this.data = null;
    this.body = h('div.page-inner');
    this.mode = h('div.segmented');
    const topbar = h(
      'header.topbar.mem-top',
      h('button.icon-btn.menu-btn', { onclick: ctx.toggleDrawer, 'aria-label': tr('Menu') }, icon('menu')),
      h('div.grow', h('h1', tr('Memory')), h('div.sub', tr('What Vicar knows about you, your projects and how you like things done.'))),
      h(
        'div.mem-tools',
        h('span.faint', { style: { fontSize: '13px' } }, tr('Self-improvement')),
        this.mode,
        h('button.btn.small', { onclick: () => this.reflect() }, icon('refresh'), tr('Reflect now')),
      ),
    );
    this.el = h('section.main', { style: { flex: 1, minHeight: 0 } }, topbar, h('div.page', this.body));
    this.unsubs = [on('memory', debounce(() => this.load(), 100)), on('settings', () => this.renderMode())];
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
      opt('auto', tr('Automatic'), tr('Vicar looks back at your conversations and remembers what helps next time; everything is listed below and can be undone.')),
      opt('propose', tr('Ask first'), tr('Vicar proposes what to remember; you approve it here.')),
      opt('off', tr('Off'), tr('Vicar only remembers what you tell it to.')),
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
      toast(tr('Vicar looks back at your last conversations…'), { timeout: 3000 });
      const res = await post('/api/memory/reflect');
      toast(res?.applied?.length ? tr('Reflection made {n} change(s).', { n: res.applied.length }) : res?.skipped ? tr('Nothing to do: {reason}.', { reason: tr(res.skipped) }) : tr('Nothing new to learn right now.'));
      this.load();
    } catch (err) {
      toastError(err);
    }
  }

  render() {
    const items = this.data.items;
    const proposed = items.filter((i) => i.status === 'proposed');
    const live = items.filter((i) => i.status === 'active' || i.status === 'candidate');
    const core = live.filter((i) => i.kind === 'preference' || i.kind === 'rule' || i.kind === 'fact');
    const playbooks = live.filter((i) => i.kind === 'playbook');
    const notes = live.filter((i) => i.kind === 'note');
    const archived = items.filter((i) => i.status === 'archived').slice(-20).reverse();

    clear(
      this.body,
      this.reviewEl(),
      proposed.length
        ? h('div.section', h('h2', tr('Waiting for your approval')), h('p', tr('Vicar noticed these and would like to remember them.')), proposed.map((i) => this.itemEl(i, { proposed: true })))
        : null,
      h(
        'div.section',
        h('h2', tr('Preferences, rules and facts')),
        h('p', tr('Always in mind. Kept short on purpose, so every conversation stays cheap.'), ` ${tr('{p}% full.', { p: Math.round((this.data.core.used / this.data.core.max) * 100) })}`),
        core.length ? core.map((i) => this.itemEl(i)) : h('p.faint', tr('Nothing yet. Say “remember that I…” or correct Vicar, and it learns.')),
        this.addForm(),
      ),
      h('div.section', h('h2', tr('Playbooks')), h('p', tr('Step-by-step workflows Vicar picked up. It knows their titles and looks up the steps when one fits.')), playbooks.length ? playbooks.map((i) => this.itemEl(i)) : h('p.faint', tr('None yet.'))),
      h('div.section', h('h2', tr('Notes')), h('p', tr('Shown to Vicar when your words touch them.')), notes.length ? notes.map((i) => this.itemEl(i)) : h('p.faint', tr('None yet.'))),
      this.pagesEl(),
      this.projectsEl(),
      this.ledgerEl(),
      archived.length ? h('div.section', h('h2', tr('Archived')), h('p', tr('Unused or unhelpful items fade out here. Restore any of them.')), archived.map((i) => this.itemEl(i, { archived: true }))) : null,
    );
  }

  /** The second brain: Markdown notes Vicar opens only when it needs one. */
  pagesEl() {
    const pages = this.data.pages ?? [];
    return h(
      'div.section',
      h('h2', tr('Second brain')),
      h('p', tr('Longer notes that cost nothing until Vicar opens one. They are Markdown files with [[links]], so Obsidian can open the folder too (data/notes).')),
      pages.length
        ? pages.map((p) =>
            h(
              'div.mem-item',
              h('div.body', h('div', p.title), h('div.meta', h('span.faint', { style: { fontSize: '12px' } }, [timeAgo(p.at), p.links.length ? `→ ${p.links.join(', ')}` : null].filter(Boolean).join(' · ')))),
              h(
                'div.actions',
                h('button.icon-btn', { title: tr('Edit'), 'aria-label': tr('Edit'), onclick: () => this.editPage(p.title) }, icon('edit')),
                h('button.icon-btn', { title: tr('Delete'), 'aria-label': tr('Delete'), onclick: () => dialog(tr('Delete this note?'), h('p', p.title), { submit: tr('Delete'), danger: true, onSubmit: () => del(`/api/notes/${encodeURIComponent(p.title)}`) }) }, icon('trash')),
              ),
            ),
          )
        : h('p.faint', tr('None yet.')),
      h('button.btn', { type: 'button', onclick: () => this.editPage() }, icon('plus'), tr('New note')),
    );
  }

  async editPage(name = null) {
    try {
      const note = name ? await get(`/api/notes/${encodeURIComponent(name)}`) : { title: '', text: '' };
      const title = h('input.input', { value: note.title, maxLength: 80, required: true, disabled: Boolean(name) });
      const text = h('textarea.input', { rows: 16, required: true }, note.text);
      dialog(name ?? tr('New note'), h('div', name ? null : h('div.field', h('label', tr('Title')), title), h('div.field', h('label', tr('Text')), text)), {
        onSubmit: () => {
          if (!name && this.data.pages.some((p) => p.title.toLowerCase() === title.value.trim().toLowerCase())) throw new Error(tr('There is already a note with this title.'));
          return put(`/api/notes/${encodeURIComponent(title.value.trim())}`, { text: text.value, ...(name ? {} : { fresh: true }) });
        },
      });
    } catch (err) {
      toastError(err);
    }
  }

  /** Whether it learns at all: when it last looked back, and what came of it. */
  reviewEl() {
    const { last, waiting, error } = this.data.review;
    return h(
      'p.faint',
      last ? tr('Last look back {when}: {n} messages, {c} changes.', { when: timeAgo(last.ts), n: last.turns, c: last.changes }) : tr('Vicar has not looked back at your conversations yet.'),
      waiting ? ` ${tr('{n} messages not looked at yet.', { n: waiting })}` : null,
      error ? h('span.err', ` ${tr('The last try failed: {error}', { error: error.text })}`) : null,
    );
  }

  itemEl(i, { proposed = false, archived = false } = {}) {
    const text = i.kind === 'playbook' ? i.title : i.text;
    const meta = [
      h('span.badge' + (i.kind === 'rule' ? '.accent' : ''), tr(KIND_LABEL[i.kind] ?? i.kind)),
      i.source && i.source !== 'user' ? h('span.badge', i.source === 'reflection' ? tr('learned') : i.source) : null,
      i.status === 'candidate' ? h('span.badge.warn', { title: tr('Promoted once it proves helpful') }, tr('on trial')) : null,
      i.pinned ? h('span.badge.accent', tr('pinned')) : null,
      i.helped ? h('span.badge.ok', tr('helped {n}×', { n: i.helped })) : null,
      i.hurt ? h('span.badge.bad', tr('hurt {n}×', { n: i.hurt })) : null,
      h('span.faint', { style: { fontSize: '12px' } }, timeAgo(i.updatedAt)),
    ];
    const act = (title, name, fn) => h('button.icon-btn', { title, 'aria-label': title, onclick: fn }, icon(name));
    const actions = proposed
      ? [h('button.btn.small.primary', { onclick: () => this.patch(i.id, { status: 'active' }) }, tr('Keep')), h('button.btn.small', { onclick: () => this.remove(i.id) }, tr('Dismiss'))]
      : archived
        ? [h('button.btn.small', { onclick: () => this.patch(i.id, { status: 'active' }) }, tr('Restore')), act(tr('Delete'), 'trash', () => this.remove(i.id))]
        : [
            act(i.pinned ? tr('Unpin') : tr('Pin (never fades)'), 'pin', () => this.patch(i.id, { pinned: !i.pinned })),
            act(tr('Edit'), 'edit', () => this.edit(i)),
            act(tr('Delete'), 'trash', () => this.remove(i.id)),
          ];
    return h(
      'div.mem-item',
      h(
        'div.body',
        h('div', text),
        i.kind === 'playbook' && i.when ? h('div.faint', { style: { fontSize: '13px' } }, tr('When: {when}', { when: i.when })) : null,
        i.kind === 'playbook' && i.steps ? h('div.steps', i.steps) : null,
        h('div.meta', meta),
      ),
      h('div.actions', actions),
    );
  }

  addForm() {
    const kind = h('select.input', { style: { width: '150px' } }, h('option', { value: 'preference' }, tr('Preference')), h('option', { value: 'rule' }, tr('Rule')), h('option', { value: 'fact' }, tr('Fact')), h('option', { value: 'note' }, tr('Note')));
    const text = h('input.input', { placeholder: tr('e.g. Use pnpm, not npm, in all my JavaScript projects.'), maxLength: 300 });
    return h(
      'form.row.mem-add',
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
            toastError(err);
          }
        },
      },
      kind,
      h('div.grow', text),
      h('button.btn', { type: 'submit' }, icon('plus'), tr('Add')),
    );
  }

  projectsEl() {
    const ps = this.data.projects;
    return h(
      'div.section',
      h('h2', tr('Known projects')),
      h('p', tr('Learned from your sessions, so you can say “the shop project” instead of a path.')),
      ps.length
        ? h(
            'table.table',
            h('thead', h('tr', h('th', tr('Project')), h('th', tr('Where')), h('th', tr('Agents')), h('th', tr('Last seen')), h('th', ''))),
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
                      title: tr('Forget project'),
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
        : h('p.faint', tr('None yet. They appear as soon as agents run in project folders.')),
    );
  }

  ledgerEl() {
    const entries = this.data.ledger.slice(0, 25);
    return h(
      'div.section',
      h('h2', tr('Recent changes')),
      h('p', tr('Every change to memory, by you or by Vicar. Undo anything Vicar did.')),
      entries.length
        ? h(
            'div.ledger',
            entries.map((e) => {
              const it = e.after ?? e.before ?? {};
              const what = it.text ?? it.title ?? e.itemId ?? '';
              return h(
                'div.l',
                h('span.faint', timeAgo(e.ts)),
                h('span', h('strong', e.actor === 'user' ? tr('You ') : e.actor === 'reflection' ? tr('Vicar (reflection) ') : 'Vicar '), `${tr(OP_LABEL[e.op] ?? e.op)}: `, what, e.reason ? h('span.faint', ` — ${e.reason}`) : null),
                e.op !== 'undo' && e.actor !== 'user'
                  ? h('button.btn.small.ghost', {
                      onclick: async () => {
                        try {
                          await post('/api/memory/undo', { ledgerId: e.id });
                          this.load();
                        } catch (err) {
                          toastError(err);
                        }
                      },
                    }, icon('undo'), tr('Undo'))
                  : h('span'),
              );
            }),
          )
        : h('p.faint', tr('No changes yet.')),
    );
  }

  async patch(id, body) {
    try {
      await put(`/api/memory/${id}`, body);
      this.load();
    } catch (err) {
      toastError(err);
    }
  }

  async remove(id) {
    try {
      await del(`/api/memory/${id}`);
      this.load();
    } catch (err) {
      toastError(err);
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
            try {
              await put(`/api/memory/${i.id}`, body);
            } catch (err) {
              return toastError(err); // what you wrote stays open
            }
            close();
            this.load();
          },
        },
        h('h4', tr('Edit: {kind}', { kind: tr(KIND_LABEL[i.kind] ?? 'item') })),
        Object.entries(fields).map(([k, el]) => h('div.field', h('label', tr({ title: 'Title', when: 'When it applies', steps: 'Steps', text: 'Text' }[k])), el)),
        h('div.row', h('span.grow'), h('button.btn', { type: 'button', onclick: close }, tr('Cancel')), h('button.btn.primary', { type: 'submit' }, tr('Save'))),
      ),
    );
    document.body.append(backdrop);
    Object.values(fields)[0].focus();
  }
}
