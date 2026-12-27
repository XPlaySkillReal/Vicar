// Machines without herdr whose agents run on this server and work there over
// SSH (herdr/remotes.js): set up, tested and removed under Settings → Machines.

import { h, clear, icon } from '../dom.js';
import { post, del } from '../api.js';
import { state } from '../store.js';
import { copy } from '../clipboard.js';
import { dialog } from '../dialog.js';
import { toast } from '../toast.js';
import { tr } from '../i18n.js';

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const field = (label, el, hint) => h('div.field', h('label', { for: el.id }, label), el, hint ? h('span.hint', hint) : null);

/** Allows Vicar's key there and prints what that machine identifies itself with. */
const setupCommand = (key) => `mkdir -p -m 700 ~/.ssh && echo '${key}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && cat /etc/ssh/ssh_host_*_key.pub`;

export function addRemote() {
  const label = h('input.input#rm-label', { required: true, maxLength: 40, autocomplete: 'off', placeholder: 'Build server' });
  const host = h('input.input#rm-host', { required: true, autocomplete: 'off', spellcheck: false, placeholder: '192.168.0.10' });
  const port = h('input.input#rm-port', { type: 'number', min: 1, max: 65535, value: '22' });
  const user = h('input.input#rm-user', { required: true, autocomplete: 'off', spellcheck: false, placeholder: 'dev' });
  const keys = h('textarea.input#rm-keys', { rows: 3, required: true, spellcheck: false, placeholder: 'ssh-ed25519 AAAA…' });
  const command = h('div');
  const idOf = () => label.value.trim().toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
  let shownFor = null;
  const showCommand = async () => {
    const id = idOf();
    if (id === shownFor) return;
    if (!ID.test(id)) return void clear(command, h('p.hint', tr('Give the machine a name first.')));
    shownFor = id;
    try {
      const text = setupCommand((await post('/api/remotes/key', { id })).publicKey);
      if (id === shownFor) clear(command, h('code.pubkey', text), h('button.btn.small', { type: 'button', style: { marginTop: '6px' }, onclick: () => copy(text) }, icon('copy'), tr('Copy')));
    } catch (err) {
      shownFor = null;
      clear(command, h('p.close-warn', err.message));
    }
  };
  label.addEventListener('change', showCommand);
  clear(command, h('p.hint', tr('Give the machine a name first.')));
  dialog(
    tr('Add a machine without herdr'),
    [
      h('p', tr('The agents run on this server, signed in as always. Their commands and file changes go to that machine over SSH. It needs neither herdr nor an agent. Claude Code and Codex can do this.')),
      field(tr('Name'), label),
      h('div.ns-grid', field(tr('Address'), host), field(tr('Port'), port)),
      field(tr('User'), user, tr('The agents can do there what this user can. Pick one with no more rights than the work needs.')),
      h('div.field', h('label', tr('Run this once on that machine as that user:')), command, h('span.hint', tr('It allows a key made for this machine only, and prints what the machine identifies itself with. The key lies unencrypted in Vicar’s data folder, since agents need it while Vicar is locked.'))),
      field(tr('What the command printed'), keys),
    ],
    {
      submit: tr('Add'),
      onSubmit: async () => {
        const id = idOf();
        if (id !== shownFor) {
          await showCommand();
          throw new Error(tr('The name changed: run the command above for it first.'));
        }
        await post('/api/remotes', { id, label: label.value, host: host.value, port: Number(port.value), username: user.value, hostKeys: keys.value });
        const added = state.fleet.tree.find((m) => m.id === id) ?? { id, label: label.value };
        setTimeout(() => testRemote(added), 0);
      },
    },
  );
}

export function testRemote(def) {
  const folder = h('input.input#rm-folder', { autocomplete: 'off', spellcheck: false, placeholder: '/srv/shop' });
  dialog(tr('Test {name}', { name: def.label }), field(tr('A project folder there'), folder, tr('Optional. With it, Vicar tries the whole way an agent’s commands take.')), {
    submit: tr('Test connection'),
    onSubmit: async () => {
      const { host } = await post(`/api/remotes/${encodeURIComponent(def.id)}/test`, { folder: folder.value.trim() });
      toast(host ? tr('Commands run on {host}.', { host }) : tr('The connection works.'));
    },
  });
}

export function removeRemote(def) {
  const open = state.fleet.tree.find((m) => m.id === def.id)?.workspaces.flatMap((w) => w.panes).length ?? 0;
  const force = h('input', { type: 'checkbox', required: true });
  dialog(
    tr('Remove machine'),
    [
      h('p', tr('Remove {name}? Vicar deletes its key for it. Nothing changes on the machine; take the key out of ~/.ssh/authorized_keys there yourself.', { name: def.label })),
      open ? h('p.close-warn', tr('Sessions are still open there: {n}. Their commands stop working; you can only read and close them then.', { n: open })) : null,
      open ? h('label.switch', force, tr('Remove it all the same')) : null,
    ],
    {
      submit: tr('Remove'),
      danger: true,
      onSubmit: () => del(`/api/remotes/${encodeURIComponent(def.id)}${open ? '?force=1' : ''}`),
    },
  );
}
