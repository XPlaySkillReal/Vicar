import { h, clear, icon, timeAgo, clockTime } from '../dom.js';
import { get, post, put, del } from '../api.js';
import { agentName, agentsOf, state, set, on, inApp } from '../store.js';
import { agentBadge } from './parts.js';
import { effortLabel, MODES } from './pickers.js';
import { browserNotify, setBrowserNotify } from '../browser-notify.js';
import { saveSettings, applyTheme } from '../main.js';
import { toast, toastError } from '../toast.js';
import { dialog } from '../dialog.js';
import { copy } from '../clipboard.js';
import { checkDesktopUpdate, inDesktopApp, installDesktopUpdate, staySignedIn, staysSignedIn } from '../desktop.js';
import { checkPhoneUpdate, inAndroidApp } from '../phone-app.js';
import { ownZone } from '../clock.js';
import { addRemote, removeRemote, testRemote } from './remote-machine.js';
import { getLanguage, LANGUAGES, tr } from '../i18n.js';

const SECTIONS = [
  ['machines', 'Machines'],
  ['orchestrator', 'Orchestrator'],
  ['sessions', 'Agents'],
  ['voice', 'Voice'],
  ['notifications', 'Notifications'],
  ['phone', 'Phone app'],
  ['desktop', 'Desktop app'],
  ['appearance', 'Appearance'],
  ['security', 'Security'],
];

const THEMES = [
  ['neutral', 'Neutral', 'Black and white, light or dark like your device'],
  ['neutral-dark', 'Neutral dark', 'Black, blue accent'],
  ['neutral-light', 'Neutral light', 'White, blue accent'],
  ['vestry', 'Vestry', 'Warm dark, brass accent'],
  ['parchment', 'Parchment', 'Warm light, oxblood accent'],
  ['nocturne', 'Nocturne', 'Deep navy, teal accent'],
  ['phosphor', 'Phosphor', 'Green terminal glow'],
  ['slate', 'Slate', 'Clean light, blue accent'],
  ['contrast', 'High contrast', 'Maximum legibility'],
];

// The state each section shows. Re-rendering for anything else would only drop
// what the user has typed or opened.
const USES = {
  machines: ['fleet', 'machines'],
  orchestrator: ['settings', 'orchestrator'],
  sessions: ['settings'],
  voice: ['settings', 'voice'],
  notifications: ['settings'],
  phone: ['devices', 'phoneUpdate'],
  desktop: ['desktopUpdate', 'devices'],
  appearance: ['settings'],
  security: [],
};

/** An entry among the paired devices that is a PC with the desktop app. */
const isDesktop = (d) => d.platform === 'linux';

const percent = (p) => Math.min(100, Math.round((p.done / p.total) * 100));
const megabytes = (p) => ({ done: Math.round(p.done / 1e6), total: Math.round(p.total / 1e6) });

/** Where a machine is, in a few words. */
function machineAddress(def) {
  if (def.kind === 'remote') return def.address;
  if (def.kind === 'ssh') return `${def.username}@${def.host}${def.port !== 22 ? `:${def.port}` : ''}`;
  if (def.kind === 'openssh') return `ssh ${def.target}`;
  return '';
}

/** A select of [value, label, disabled?]; a value that is not among them is added. */
const select = (id, value, options, onchange, label = null) =>
  h('select.input', { id, 'aria-label': label, onchange: (ev) => onchange(ev.target.value) }, options.map(([v, text, disabled]) => h('option', { value: v, selected: v === value, disabled: Boolean(disabled) }, text)));

function modelChoices(agents, agent, current) {
  const list = (agents.find((a) => a.id === agent)?.models ?? []).map((m) => [m.id, m.label]);
  if (!list.some(([id]) => id === '')) list.unshift(['', tr('The agent’s default')]);
  if (current && !list.some(([id]) => id === current)) list.push([current, current]);
  return list;
}

let open = null;

export function openSettings(section = 'machines') {
  if (open) return open.show(section);
  open = new SettingsModal(section);
}

class SettingsModal {
  constructor(section) {
    this.section = section;
    this.installs = {}; // downloads shown: kind -> { el, update }
    this.nav = h('nav.modal-nav', h('h3', tr('Settings')));
    this.title = h('h4');
    this.content = h('div.modal-content');
    this.settled = false; // a choice was just made: nothing is typed or open any more
    for (const ev of ['pointerdown', 'keydown']) this.content.addEventListener(ev, () => (this.settled = false));
    // A select keeps the focus after a choice, but what depends on it has to follow.
    this.content.addEventListener('change', (ev) => ev.target.matches('select') && (this.settled = true));
    this.backdrop = h(
      'div.modal-backdrop',
      { onclick: (ev) => ev.target === this.backdrop && this.close() },
      h(
        'div.modal',
        { role: 'dialog', 'aria-modal': 'true', 'aria-label': tr('Settings') },
        this.nav,
        h(
          'div.modal-body',
          h('div.modal-head', this.title, h('button.icon-btn', { onclick: () => this.close(), 'aria-label': tr('Close settings') }, icon('close'))),
          this.content,
        ),
      ),
    );
    this.onKey = (ev) => ev.key === 'Escape' && !document.querySelector('.dialog') && this.close();
    window.addEventListener('keydown', this.onKey);
    this.unsubs = [
      ...['settings', 'voice', 'fleet', 'machines', 'orchestrator', 'devices', 'desktopUpdate', 'phoneUpdate'].map((key) => on(key, () => USES[this.section].includes(key) && this.renderSoon())),
      on('machineInstall', (_v, msg) => this.onInstall(msg)),
      on('devices', (list) => this.onDevices(list)),
      on('voiceInstall', (p) => this.showProgress('model', p)),
      on('secondInstall', (p) => this.showProgress('second', p)),
      on('ttsInstall', (p) => this.showProgress('tts', p)),
    ];
    document.body.append(this.backdrop);
    this.show(section);
    if (section === 'phone') checkPhoneUpdate();
    this.refreshMachines();
  }

  close() {
    this.unsubs.forEach((u) => u());
    window.removeEventListener('keydown', this.onKey);
    this.backdrop.remove();
    open = null;
  }

  show(section) {
    this.section = section;
    clear(
      this.nav,
      h('h3', tr('Settings')),
      SECTIONS.map(([id, label]) => h('button.nav-item' + (id === section ? '.active' : ''), { onclick: () => this.show(id) }, tr(label))),
    );
    // On a phone the sections are one row, wider than the screen.
    this.nav.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'center' });
    this.title.textContent = tr(SECTIONS.find(([id]) => id === section)?.[1] ?? '');
    this.render();
    if (section === 'desktop' && !inApp) checkDesktopUpdate({ force: !inDesktopApp });
  }

  renderSoon() {
    // Don't re-render while the user is typing in a field.
    if (!this.settled && this.content.contains(document.activeElement) && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
    clearTimeout(this.t);
    this.t = setTimeout(() => this.render(), 50);
  }

  render() {
    const fn = this[`render_${this.section}`];
    const scroll = this.content.scrollTop;
    const focused = this.content.contains(document.activeElement) ? document.activeElement.id : '';
    clear(this.content, fn.call(this));
    this.content.scrollTop = scroll;
    if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
  }

  async refreshMachines() {
    try {
      set('machines', await get('/api/machines'));
    } catch {
      /* ignore */
    }
  }

  // ------------------------------------------------------------ machines
  render_machines() {
    const live = new Map(state.fleet.tree.map((m) => [m.id, m]));
    const local = state.fleet.tree.find((m) => m.id === 'local');
    const card = (def, m) => {
      const status = m?.status ?? (def.enabled ? 'connecting' : 'idle');
      const untrusted = m?.errorCode === 'HOSTKEY_UNTRUSTED' && m.seenHostKey;
      return h(
        'div.machine-card',
        h(`span.dot.${status}`),
        h(
          'div',
          { style: { minWidth: 0, overflowWrap: 'anywhere' } },
          h('div', h('strong', def.label), ' ', h('span.faint', machineAddress(def))),
          def.kind === 'remote' ? h('div.faint', { style: { fontSize: '12px' } }, tr('Its agents run on this server and work there over SSH.')) : null,
          def.kind === 'remote' ? null : h('div.agent-chips', (m?.status === 'online' ? this.agentsAt(def.id).agents : []).filter((a) => a.installed).map((a) => h(`span.agent-chip${a.signedIn === false ? '.off' : ''}`, { title: a.signedIn === false ? tr('Not signed in. In a terminal on that machine: {command}', { command: a.login }) : (a.version ?? '') }, agentBadge(a.id), a.label, a.signedIn === false ? h('span.faint', tr('not signed in')) : null))),
          m?.error && m.status !== 'missing' ? h('div.err', m.error) : null,
          this.installPanel(def, m),
          untrusted
            ? h(
                'div.callout.warn',
                { style: { margin: '8px 0 0' } },
                tr('First connection. The server identifies itself with '),
                h('code', m.seenHostKey),
                tr('. If that matches the server ('),
                h('code', 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'),
                tr('), trust it.'),
                h('div', { style: { marginTop: '8px' } }, h('button.btn.small.primary', { onclick: () => this.trust(def.id, m.seenHostKey) }, tr('Trust this server'))),
              )
            : null,
        ),
        def.id === 'local'
          ? h('span.badge', tr('this server'))
          : def.kind === 'remote'
          ? h(
              'div.row',
              { style: { gap: '4px' } },
              def.removed ? null : h('button.icon-btn', { title: tr('Reconnect'), onclick: () => post(`/api/machines/${def.id}/reconnect`) }, icon('refresh')),
              def.removed ? null : h('button.icon-btn', { title: tr('Test connection'), onclick: () => testRemote(def) }, icon('plug')),
              def.removed ? null : h('button.icon-btn', { title: tr('Remove'), onclick: () => removeRemote(def) }, icon('trash')),
            )
          : h(
              'div.row',
              { style: { gap: '4px' } },
              h('button.icon-btn', { title: tr('Reconnect'), onclick: () => post(`/api/machines/${def.id}/reconnect`) }, icon('refresh')),
              h('button.icon-btn', { title: tr('Edit'), onclick: () => this.machineDialog(def) }, icon('edit')),
              h('button.icon-btn', { title: tr('Remove'), onclick: () => this.removeMachine(def) }, icon('trash')),
            ),
      );
    };
    return [
      h('p.muted', { style: { marginTop: 0 } }, tr('On each machine a small app of Vicar runs the agents and keeps their threads, also while Vicar is away. Connection details are stored encrypted with your password.')),
      local ? card({ id: 'local', label: local.label, kind: 'local' }, local) : null,
      state.machines.map((def) => card(def, live.get(def.id))),
      state.fleet.tree.filter((m) => m.kind === 'remote').map((m) => card(m, m)),
      h('div.row', { style: { marginTop: '16px' } }, h('button.btn.primary', { onclick: () => this.machineDialog() }, icon('plus'), tr('Add machine')), h('button.btn', { onclick: () => addRemote() }, icon('plus'), tr('Add machine without installing anything'))),
    ];
  }

  /** Vicar's app on that machine: put it there, or bring it up to date. */
  installPanel(def, m) {
    if (!m || def.kind === 'remote') return null;
    const now = this.installs[def.id];
    if (now?.step) return h('div.callout', { style: { margin: '8px 0 0' } }, h('span.spin'), ' ', now.step);
    const missing = m.status === 'missing';
    if (!missing && !m.outdated && !now?.error) return null;
    return h(
      `div.callout${now?.error ? '.bad' : ''}`,
      { style: { margin: '8px 0 0' } },
      now?.error ?? (missing ? tr('Vicar’s app is not on this machine yet. It goes into the home folder of that user and needs Node.js, which is fetched if there is none.') : tr('The app there is older than this Vicar. Threads that are working go on after the update.')),
      h('div', { style: { marginTop: '8px' } }, h('button.btn.small.primary', { type: 'button', onclick: () => this.install(def.id) }, missing ? tr('Install') : tr('Update'))),
    );
  }

  async install(id) {
    this.installs[id] = { step: tr('Starting…') };
    this.render();
    try {
      await post(`/api/machines/${encodeURIComponent(id)}/install`);
    } catch (err) {
      this.installs[id] = { error: err.message };
      this.render();
    }
  }

  onInstall({ machine, step, done, error }) {
    this.installs[machine] = done ? null : error ? { error } : { step };
    if (done) toast(tr('The machine is ready.'), { timeout: 4000 });
    if (this.section === 'machines') this.renderSoon();
  }

  async trust(id, fingerprint) {
    try {
      await post(`/api/machines/${id}/trust`, { fingerprint });
      await this.refreshMachines();
      toast(tr('Trusted. Connecting…'));
    } catch (err) {
      toastError(err);
    }
  }

  async removeMachine(def) {
    dialog(tr('Remove machine'), h('p', tr('Remove {name}? Its threads disappear from Vicar; nothing changes on the machine.', { name: def.label })), {
      submit: tr('Remove'),
      danger: true,
      onSubmit: async () => {
        await del(`/api/machines/${def.id}`);
        await this.refreshMachines();
      },
    });
  }

  machineDialog(existing = null) {
    const m = existing ?? { kind: 'ssh', port: 22, auth: { type: state.boot?.hasSshAgent ? 'agent' : 'vicar-key' }, enabled: true };
    const f = {
      label: h('input.input', { value: m.label ?? '', placeholder: tr('e.g. build server'), maxLength: 40, required: true }),
      host: h('input.input', { value: m.host ?? '', placeholder: tr('host name or IP') }),
      port: h('input.input', { value: m.port ?? 22, type: 'number', min: 1, max: 65535 }),
      username: h('input.input', { value: m.username ?? '', placeholder: tr('user'), autocomplete: 'off' }),
      target: h('input.input', { value: m.target ?? '', placeholder: tr('user@host or a Host from ~/.ssh/config') }),
      privateKey: h('textarea.input.mono', { rows: 5, placeholder: existing?.auth?.hasPrivateKey ? tr('Stored. Paste a new key to replace it.') : '-----BEGIN OPENSSH PRIVATE KEY-----', style: { fontSize: '12px' } }),
      passphrase: h('input.input', { type: 'password', placeholder: existing?.auth?.hasPassphrase ? tr('Stored. Type to replace.') : tr('only if the key has one'), autocomplete: 'new-password' }),
      password: h('input.input', { type: 'password', placeholder: existing?.auth?.hasPassword ? tr('Stored. Type to replace.') : '', autocomplete: 'new-password' }),
    };
    let kind = m.kind;
    let authType = m.auth?.type ?? 'agent';
    let trustFingerprint = null;
    const result = h('div');
    const body = h('div');
    const kindSeg = h('div.segmented');

    const collect = () => ({
      id: existing?.id,
      label: f.label.value,
      kind,
      host: f.host.value,
      port: Number(f.port.value) || 22,
      username: f.username.value,
      target: f.target.value,
      trustFingerprint,
      auth: { type: authType, privateKey: f.privateKey.value, passphrase: f.passphrase.value, password: f.password.value },
    });

    // A div, not a button: some options contain their own inputs.
    const choice = (id, t, d, extra) =>
      h(
        'div.choice' + (authType === id ? '.on' : ''),
        {
          role: 'radio',
          tabindex: 0,
          'aria-checked': String(authType === id),
          onclick: () => {
            if (authType === id) return;
            authType = id;
            draw();
          },
          onkeydown: (ev) => {
            if ((ev.key === 'Enter' || ev.key === ' ') && ev.target === ev.currentTarget) {
              ev.preventDefault();
              authType = id;
              draw();
            }
          },
        },
        h('input', { type: 'radio', checked: authType === id, tabindex: -1, 'aria-hidden': 'true' }),
        h('div', h('div.t', t), h('div.d', d), authType === id ? extra : null),
      );

    const vicarKeyBox = () => {
      if (!state.vicarKey) {
        return h(
          'div',
          { style: { marginTop: '8px' } },
          h(
            'button.btn.small',
            {
              type: 'button',
              onclick: async (ev) => {
                ev.stopPropagation();
                const res = await post('/api/keys/generate');
                set('vicarKey', res.publicKey);
                draw();
              },
            },
            tr('Generate key'),
          ),
        );
      }
      const line = `echo '${state.vicarKey}' >> ~/.ssh/authorized_keys`;
      return h(
        'div',
        { style: { marginTop: '8px' }, onclick: (ev) => ev.stopPropagation() },
        h('div.d', tr('Run this once on the remote machine as that user:')),
        h('code.pubkey.mono', line),
        h('button.btn.small', { type: 'button', style: { marginTop: '6px' }, onclick: () => copy(line) }, tr('Copy')),
      );
    };

    const draw = () => {
      clear(
        kindSeg,
        [
          ['ssh', tr('SSH')],
          ['openssh', tr('System ssh')],
        ].map(([id, label]) =>
          h(
            'button',
            {
              type: 'button',
              class: kind === id ? 'on' : '',
              onclick: () => {
                kind = id;
                draw();
              },
            },
            label,
          ),
        ),
      );
      let fields;
      if (kind === 'ssh') {
        fields = [
          h('div.grid2', h('div.field', h('label', tr('Host')), f.host), h('div.field', h('label', tr('User')), f.username)),
          h('div.field', { style: { maxWidth: '140px' } }, h('label', tr('Port')), f.port),
          h('div.label', { style: { marginBottom: '8px' } }, tr('Sign in with')),
          h(
            'div.choice-list',
            choice('vicar-key', tr('A Vicar key (recommended)'), tr('Vicar makes its own key pair. You add the public key to the server once.'), vicarKeyBox()),
            state.boot?.hasSshAgent ? choice('agent', tr('My SSH agent'), tr('Uses the keys loaded in the SSH agent of the user running Vicar.')) : null,
            choice('key', tr('A private key'), tr('Paste a key. It is stored encrypted, never in plain text.'), h('div', { style: { marginTop: '8px' }, onclick: (e) => e.stopPropagation() }, f.privateKey, h('div', { style: { marginTop: '8px' } }, f.passphrase))),
            choice('password', tr('A password'), tr('Works, but keys are safer.'), h('div', { style: { marginTop: '8px' }, onclick: (e) => e.stopPropagation() }, f.password)),
          ),
        ];
      } else {
        fields = [
          h('div.callout', tr('Uses the ssh command and ~/.ssh/config of the user running Vicar. Keys and host checks are handled by OpenSSH.')),
          h('div.field', h('label', tr('SSH target')), f.target),
          h('div.field', { style: { maxWidth: '140px' } }, h('label', tr('Port (optional)')), f.port),
        ];
      }
      clear(
        body,
        h('div.field', h('label', tr('Name')), f.label),
        h('div.field', h('label', tr('How to connect')), kindSeg),
        fields,
      );
    };

    const test = async () => {
      clear(result, h('div.callout', tr('Connecting…')));
      try {
        const r = await post('/api/machines/test', collect());
        if (r.ok) {
          clear(result, h('div.callout', h('strong', tr('Connected. ')), r.missing ? tr('Vicar’s app is not there yet. Save the machine, then install it with one click.') : tr('Vicar’s app {version} runs there, threads: {n}.', { version: r.version ?? '', n: r.threads })));
          if (r.hostKey) trustFingerprint = r.hostKey;
        } else if (r.code === 'HOSTKEY_UNTRUSTED' && r.fingerprint) {
          clear(
            result,
            h(
              'div.callout.warn',
              h('strong', tr('Is this the right server? ')),
              tr('It identifies itself with '),
              h('code', r.fingerprint),
              tr('. Compare with '),
              h('code', 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'),
              tr(' on the server.'),
              h(
                'div',
                { style: { marginTop: '8px' } },
                h(
                  'button.btn.small.primary',
                  {
                    type: 'button',
                    onclick: () => {
                      trustFingerprint = r.fingerprint;
                      test();
                    },
                  },
                  tr('Trust and test again'),
                ),
              ),
            ),
          );
        } else {
          clear(result, h('div.callout.bad', r.code === 'HOSTKEY_MISMATCH' ? h('strong', tr('Host key changed! ')) : null, r.error));
        }
      } catch (err) {
        clear(result, h('div.callout.bad', err.message));
      }
    };

    const close = () => backdrop.remove();
    const backdrop = h(
      'div.modal-backdrop',
      { onclick: (ev) => ev.target === backdrop && close() },
      h(
        'form.dialog',
        {
          onsubmit: async (ev) => {
            ev.preventDefault();
            try {
              if (existing) await put(`/api/machines/${existing.id}`, collect());
              else await post('/api/machines', collect());
              await this.refreshMachines();
              close();
              toast(tr('{name} saved. Connecting…', { name: f.label.value }));
            } catch (err) {
              clear(result, h('div.callout.bad', err.message));
            }
          },
        },
        h('h4', existing ? tr('Edit {name}', { name: existing.label }) : tr('Add a machine')),
        body,
        result,
        h('div.row', { style: { marginTop: '8px' } }, h('button.btn', { type: 'button', onclick: test }, tr('Test connection')), h('span.grow'), h('button.btn', { type: 'button', onclick: close }, tr('Cancel')), h('button.btn.primary', { type: 'submit' }, tr('Save'))),
      ),
    );
    draw();
    document.body.append(backdrop);
    f.label.focus();
  }

  // ------------------------------------------------------------ orchestrator
  render_orchestrator() {
    const o = state.settings.orchestrator;
    const srv = state.orchestrator ?? {};
    const save = (patch) => saveSettings({ orchestrator: patch }).catch(toastError);
    const machineId = o.machine || 'local';
    const { agents, loading } = this.agentsAt(machineId);
    const agent = o.agent || 'auto';
    const usable = agents.filter((a) => a.installed);
    const now = agent === 'auto' ? (srv.brainKind ?? usable.find((a) => a.signedIn !== false)?.id) : agent;
    return [
      h('div.section', h('p', tr('The orchestrator is a coding agent of your choice, signed in with your own account. It has no hands of its own: it can only start and steer threads, remember things and plan. No API key.'))),
      this.brainStatus(o, srv),
      h(
        'div.grid2',
        h('div.field', h('label', { for: 'or-machine' }, tr('Runs on')), select('or-machine', machineId, state.fleet.tree.filter((m) => m.kind !== 'remote').map((m) => [m.id, m.status === 'online' ? m.label : `${m.label} (${tr('offline')})`]), (v) => save({ machine: v }))),
        h('div.field', h('label', { for: 'or-agent' }, tr('Agent')), select('or-agent', agent, [['auto', tr('Automatic')], ...agents.map((a) => [a.id, a.installed ? (a.signedIn === false ? `${a.label} (${tr('not signed in')})` : a.label) : `${a.label} (${tr('not installed')})`, !a.installed])], (v) => save({ agent: v }))),
        now ? h('div.field', h('label', { for: 'or-model' }, tr('Model for {agent}', { agent: agentName(now) })), select('or-model', o.models?.[now] ?? '', modelChoices(agents, now, o.models?.[now]), (v) => save({ models: { [now]: v } })), h('span.hint', tr('A small, quick model is enough: the work is done by the agents it starts.'))) : null,
        h('div.field', h('label', { for: 'or-lang' }, tr('Reply language')), h('input.input#or-lang', { value: o.language ?? '', placeholder: 'English', onchange: (ev) => save({ language: ev.target.value }) }), h('span.hint', tr('Pick a voice that speaks it, too.'))),
      ),
      loading ? h('p.hint', tr('Checking which agents are installed…')) : usable.length ? null : h('div.callout.warn', tr('No coding agent found there. Install one (Claude Code, Codex, Antigravity or OpenCode) and sign in.')),
      h('label.switch', h('input', { type: 'checkbox', checked: Boolean(o.ultra), onchange: (ev) => save({ ultra: ev.target.checked }) }), tr('Ultra: carries jobs through to a checked result by itself')),
      h('p.hint', tr('It cuts your request into parts, starts agents in copies of the project, answers them, runs the tests and has another agent review everything. What passed is merged, pushed and deployed without asking, after a look for private data and only the way the project has for it. You are asked where no way is clear and for whatever cannot be undone. “Do not deploy” in your request is enough to prevent it. This uses clearly more of your agents’ limits.')),
      h(
        'div.field',
        h('label', { for: 'or-tidy' }, tr('Ultra deletes finished sessions')),
        select('or-tidy', String(o.tidyHours ?? 24), [['0', tr('Never')], ['6', tr('after {n} hours', { n: 6 })], ['24', tr('after {n} hours', { n: 24 })], ['72', tr('after {n} days', { n: 3 })], ['168', tr('after {n} days', { n: 7 })]], (v) => save({ tidyHours: Number(v) })),
        h('span.hint', tr('Counted from when something last happened in it. Never one that still works, waits or failed, that something is planned for, whose last answer asks you something, that you have neither read nor put aside, or whose changes are not committed and merged. “Ultra: hands off” in a thread’s menu keeps it.')),
      ),
      h('label.switch', h('input', { type: 'checkbox', checked: o.confirmDangerous, onchange: (ev) => save({ confirmDangerous: ev.target.checked }) }), tr('Ask before risky actions (deleting threads, allowing what agents ask for, running commands)')),
      h('div.row', { style: { marginTop: '16px' } }, h('button.btn', { type: 'button', onclick: () => post('/api/conversation/new', {}).then(() => toast(tr('The next message starts a new conversation.'), { timeout: 2500 }), toastError) }, icon('refresh'), tr('New conversation')), h('span.hint', tr('Memory is kept.'))),
    ];
  }

  /** What runs as the orchestrator, and why it is not (yet) what is chosen. */
  brainStatus(o, srv) {
    const picked = o.agent && o.agent !== 'auto' ? agentName(o.agent) : null;
    if (srv.brainStarting) return h('div.callout', { role: 'status' }, picked ? tr('Starting {agent}…', { agent: picked }) : tr('Starting the orchestrator agent…'));
    if (srv.brainError) return h('div.callout.warn', { role: 'status' }, picked ? tr('{agent} is not running, and no other agent takes its place: {error}', { agent: picked, error: srv.brainError }) : srv.brainError);
    if (!srv.brain) return null;
    const applied = (!picked || srv.brainKind === o.agent) && srv.brainSession?.split('/')[0] === (o.machine || 'local');
    if (applied) return h('div.callout.ok', { role: 'status' }, tr('Running: {brain}.', { brain: srv.brain }));
    return h('div.callout', { role: 'status' }, tr('Your choice is not applied yet. Still running: {brain}.', { brain: srv.brain }));
  }

  // ------------------------------------------------------------ agents
  /** Which agent, model and effort a thread gets when nobody names one. */
  render_sessions() {
    const cfg = state.settings.sessions;
    const machineId = state.settings.orchestrator.machine || 'local';
    const { agents, loading } = this.agentsAt(machineId);
    const save = (patch) => saveSettings({ sessions: patch }).then(() => this.renderSoon(), toastError);
    const row = (a) => {
      const model = cfg.models[a.id] ?? '';
      const efforts = a.models.find((m) => m.id === model)?.efforts ?? [];
      return h(
        'div.agent-setting',
        h('div.agent-setting-name', agentBadge(a.id), h('div', h('strong', a.label), h('div.faint', !a.installed ? tr('not installed') : a.signedIn === false ? tr('not signed in') : (a.version ?? '')))),
        a.installed && a.signedIn !== false
          ? [
              select(`md-${a.id}`, model, modelChoices(agents, a.id, model), (v) => save({ models: { [a.id]: v }, efforts: { [a.id]: '' } }), tr('Model for {agent}', { agent: a.label })),
              efforts.length ? select(`ef-${a.id}`, cfg.efforts[a.id] ?? '', [['', tr('Default')], ...efforts.map((e) => [e, effortLabel(e)])], (v) => save({ efforts: { [a.id]: v } }), tr('Effort level for {agent}', { agent: a.label })) : h('span'),
            ]
          : h('code.agent-login', a.installed ? a.login : ''),
      );
    };
    return [
      h('div.section', h('p', tr('What a new thread starts with when neither you nor the orchestrator says otherwise.'))),
      h(
        'div.grid2',
        h('div.field', h('label', { for: 'default-agent' }, tr('Default agent')), select('default-agent', cfg.agent, [['', tr('The one the machine uses most')], ...agents.map((a) => [a.id, a.label])], (v) => save({ agent: v }))),
        h('div.field', h('label', { for: 'default-mode' }, tr('What it may do by itself')), select('default-mode', cfg.mode, Object.entries(MODES).map(([id, m]) => [id, tr(m.label)]), (v) => save({ mode: v })), h('span.hint', tr(MODES[cfg.mode]?.note ?? ''))),
      ),
      h('div.row', h('h2.grow', tr('Agents on {machine}', { machine: state.fleet.tree.find((m) => m.id === machineId)?.label ?? machineId })), h('button.btn.small.ghost', { type: 'button', disabled: loading, onclick: () => this.agentsAt(machineId, true) }, icon('refresh'), loading ? tr('Checking…') : tr('Check again'))),
      agents.map(row),
      loading && !agents.length ? h('p.hint', tr('Checking which agents are installed…')) : null,
      h('label.switch', { style: { marginTop: '16px' } }, h('input', { type: 'checkbox', checked: Boolean(cfg.continueAfterLimit), onchange: (ev) => save({ continueAfterLimit: ev.target.checked }) }), tr('After a usage limit resets, tell agents that stopped at it to continue')),
      h('p.hint', tr('Without you, so it uses your next limit, too. Off: each thread that stopped offers it.')),
    ];
  }

  /** The agents of a machine as last asked; what is not known yet comes with the next drawing. */
  agentsAt(machineId, refresh = false) {
    const known = (this.agentInfo ??= new Map());
    const hit = known.get(machineId);
    if (!hit || refresh) {
      known.set(machineId, { agents: hit?.agents ?? [], loading: true });
      agentsOf(machineId, { refresh })
        .then((agents) => known.set(machineId, { agents, loading: false }), (err) => (known.set(machineId, { agents: [], loading: false }), toastError(err)))
        .then(() => ['machines', 'orchestrator', 'sessions'].includes(this.section) && this.renderSoon());
      if (refresh) this.renderSoon();
    }
    return known.get(machineId);
  }

  // ------------------------------------------------------------ voice
  render_voice() {
    const v = state.settings.voice;
    const st = { stt: state.voice?.stt ?? {}, tts: state.voice?.tts ?? {} };
    const save = async (patch) => {
      this.settled = true; // what depends on it shows at once, though the field still has the focus
      try {
        await saveSettings({ voice: patch });
      } catch (err) {
        toastError(err);
        this.renderSoon(); // back to what counts
      }
    };
    return [...this.voiceIn(v, st.stt, save), ...this.voiceOut(v, st.tts, save), this.voiceMore(v, st, save)];
  }

  /** One setting: what it is and does on the left, its control on the right, anything longer below. */
  settingRow(id, title, hint, control, ...below) {
    return h('div.set-row', h('div.set-text', h('label', { for: id }, title), hint ? h('span.hint', hint) : null), h('div.set-control', control), below.some(Boolean) ? h('div.set-below', below) : null);
  }

  /** Names of the speech models, by key: "de" (fast) and "de-accurate". */
  sttNames(stt) {
    const names = { en: tr('English'), de: tr('German'), fr: tr('French'), es: tr('Spanish'), it: tr('Italian'), nl: tr('Dutch'), pt: tr('Portuguese'), sv: tr('Swedish'), tr: tr('Turkish'), he: tr('Hebrew') };
    const languages = Object.keys(names);
    for (const l of languages) if (stt.models?.includes(`${l}-accurate`)) names[`${l}-accurate`] = tr('{language} (accurate)', { language: names[l] });
    return { names, languages };
  }

  /** The key of the model for a language, in the variant picked. */
  sttKey(stt, cfg, language = cfg.language, variant = cfg.model) {
    return variant === 'accurate' && stt.models?.includes(`${language}-accurate`) ? `${language}-accurate` : language;
  }

  voiceIn(v, stt, save) {
    const cfg = v.stt;
    const { names, languages } = this.sttNames(stt);
    const server = cfg.engine === 'kroko';
    const local = server && !cfg.krokoUrl;
    const machine = stt.host || tr('this server');
    const missing = (key) => (local && !stt.installedModels?.includes(key) ? ` (${tr('download needed')})` : '');
    const where = !server
      ? tr('Depending on the browser, your audio is sent to its maker.')
      : cfg.krokoUrl
        ? tr('Your audio goes to your own Kroko server (see Advanced).')
        : tr('Your audio stays on {machine}, where Vicar runs.', { machine });
    return [
      h('div.set-head', h('h2', tr('You speak')), this.sttBadge(stt, cfg)),
      h(
        'div.set-group',
        this.settingRow('vo-in-lang', tr('Your language'), null, select('vo-in-lang', cfg.language, languages.map((l) => [l, names[l] + missing(this.sttKey(stt, cfg, l))]), (language) => save({ stt: { language } })), local ? this.sttModelPanel(stt, this.sttKey(stt, cfg), names) : null, server && stt.error && stt.available !== false ? h('div.callout.bad', stt.error) : null),
        this.settingRow('vo-in', tr('Turned into text by'), where, select('vo-in', cfg.engine, [['kroko', cfg.krokoUrl ? tr('Your own Kroko server') : tr('Vicar’s server ({machine})', { machine })], ['browser', tr('This browser')]], (engine) => save({ stt: { engine } }))),
        local && stt.available !== false && stt.second?.languages.includes(cfg.language) ? this.secondPassPanel(stt.second, cfg.secondPass !== false, save) : null,
      ),
    ];
  }

  voiceOut(v, tts, save) {
    const cfg = v.tts;
    const german = this.speaksGerman(cfg);
    const g = tts.german ?? { voices: [] };
    const own = cfg.engine === 'server';
    const badge = !own ? null : tts.error ? h('span.badge.bad', tr('unavailable')) : g.install && german ? h('span.badge.warn', tr('downloading…')) : tts.ready ? h('span.badge.ok', tr('ready')) : tts.loading ? h('span.badge.warn', tr('loading…')) : german && !g.installed ? h('span.badge.warn', tr('not downloaded')) : h('span.badge', tr('loads when needed'));
    const options = (list, picked) => list.map((x) => h('option', { value: x.id, selected: x.id === picked }, x.label));
    const germanVoices = g.voices ?? [];
    const voices = german
      ? h(
          'select.input#vo-voice',
          { onchange: (ev) => save({ tts: { voiceDe: ev.target.value } }) },
          [true, false].map((female) =>
            h('optgroup', { label: `Supertonic: ${female ? tr('Female voices') : tr('Male voices')}` }, options(germanVoices.filter((x) => x.model !== 'pocket' && x.female === female).map((x) => ({ id: x.id, label: female ? tr('Female {n}', { n: x.n }) : tr('Male {n}', { n: x.n }) })), g.voice)),
          ),
          germanVoices.some((x) => x.model === 'pocket')
            ? h('optgroup', { label: 'Pocket TTS' }, options(germanVoices.filter((x) => x.model === 'pocket').map((x) => ({ id: x.id, label: `${x.label} (${x.female ? tr('female') : tr('male')})` })), g.voice))
            : null,
        )
      : h('select.input#vo-voice', { onchange: (ev) => save({ tts: { voice: ev.target.value } }) }, options(tts.voices ?? [], cfg.voice));
    const sample = h('button.btn', { type: 'button', onclick: () => post('/api/voice/test').catch(toastError) }, icon('speaker'), tr('Listen'));
    const speed = h('output.set-value', { for: 'vo-speed' }, `${Number(cfg.speed).toFixed(2)}×`);
    return [
      h('div.set-head', h('h2', tr('Vicar speaks')), badge),
      h(
        'div.set-group',
        this.settingRow(
          'vo-out',
          tr('Read answers aloud'),
          own ? tr('Only the first line is spoken; the rest is on the screen.') : cfg.engine === 'browser' ? tr('Sounds simpler, but needs no memory on the server.') : tr('Answers are only shown.'),
          select('vo-out', cfg.engine, [['server', tr('With Vicar’s own voice')], ['browser', tr('With the browser’s voice')], ['off', tr('Off')]], (engine) => save({ tts: { engine } })),
        ),
        this.settingRow(
          'vo-out-lang',
          tr('Language of the answers'),
          tr('What the orchestrator writes and says.'),
          select('vo-out-lang', cfg.language ?? '', [['', tr('Like the app ({language})', { language: LANGUAGES[getLanguage()]?.name ?? getLanguage() })], ['en', 'English'], ['de', 'Deutsch']], (language) => save({ tts: { language } })),
        ),
        cfg.engine === 'off'
          ? null
          : this.settingRow(
              own ? 'vo-voice' : null,
              tr('Voice'),
              own ? null : tr('The browser picks one for the language.'),
              [own ? voices : null, sample],
              state.voiceui?.speakerOn === false ? h('div.callout.warn', tr('The sound is off in this browser. Turn it on with the speaker button in the orchestrator to hear anything.')) : null,
              own && german ? this.germanVoicePanel(g) : null,
              own && tts.error ? h('div.callout.bad', tts.error) : null,
            ),
        own
          ? this.settingRow('vo-speed', tr('Speed'), null, [
              h('input#vo-speed', { type: 'range', min: 0.8, max: 1.4, step: 0.05, value: cfg.speed, oninput: (ev) => (speed.textContent = `${Number(ev.target.value).toFixed(2)}×`), onchange: (ev) => save({ tts: { speed: Number(ev.target.value) } }) }),
              speed,
            ])
          : null,
      ),
    ];
  }

  /** Vicar speaks German: its own setting, else the orchestrator's reply language, else the app's. */
  speaksGerman(cfg) {
    if (cfg.language) return cfg.language === 'de';
    const reply = String(state.settings.orchestrator?.language ?? '').trim().toLowerCase();
    return /^(german|deutsch)\b/.test(reply) || (!/^english\b/.test(reply) && getLanguage() === 'de');
  }

  /** What hardly anyone needs to touch: which models, where they run, their memory and files. */
  voiceMore(v, { stt, tts }, save) {
    const cfg = v.stt;
    const local = cfg.engine === 'kroko' && !cfg.krokoUrl;
    const { names } = this.sttNames(stt);
    const missing = (variant) => (stt.installedModels?.includes(this.sttKey(stt, cfg, cfg.language, variant)) ? '' : ` (${tr('download needed')})`);
    const accurate = stt.models?.includes(`${cfg.language}-accurate`);
    this.moreOpen ??= Boolean(cfg.krokoUrl);
    return h(
      'details.more.set-more',
      { open: this.moreOpen, ontoggle: (ev) => (this.moreOpen = ev.target.open) },
      h('summary', tr('Advanced'), h('span.hint', tr('models, memory, own server'))),
      h(
        'div.set-group',
        local
          ? this.settingRow(
              'vo-model',
              tr('Speech recognition'),
              accurate ? tr('Accurate hears more context; the words show up about a second later.') : tr('For {language} there is only the fast model.', { language: names[cfg.language] ?? cfg.language }),
              select('vo-model', accurate ? cfg.model : 'fast', [['fast', tr('Fast') + missing('fast')], ...(accurate ? [['accurate', tr('Accurate') + missing('accurate')]] : [])], (model) => save({ stt: { model } })),
            )
          : null,
        v.tts.engine === 'server' && !this.speaksGerman(v.tts)
          ? this.settingRow('vo-dtype', tr('English voice'), tr('Compact saves memory but speaks later on most machines.'), select('vo-dtype', v.tts.dtype, [['fp32', tr('Full (about 900 MB of memory)')], ['q8', tr('Compact (about 500 MB of memory)')]], (dtype) => save({ tts: { dtype } })))
          : null,
        this.settingRow(
          'vo-unload',
          tr('Free the memory when unused'),
          tr('The next time you speak or listen takes a few seconds longer then. A minute after Vicar is closed everywhere the memory is always freed.'),
          select('vo-unload', String(v.unloadAfterMinutes ?? 15), [['5', tr('After 5 minutes')], ['15', tr('After 15 minutes')], ['60', tr('After an hour')], ['0', tr('Not while Vicar is open')]], (m) => save({ unloadAfterMinutes: Number(m) })),
        ),
        cfg.engine === 'kroko'
          ? this.settingRow('vo-url', tr('Own Kroko server'), tr('Speech recognition on another machine. Empty: Vicar does it itself.'), h('input.input#vo-url', { value: cfg.krokoUrl, placeholder: 'wss://host:6006', onchange: (ev) => save({ stt: { krokoUrl: ev.target.value.trim() } }) }))
          : null,
        this.voiceFiles(v, stt, tts, names),
      ),
      h('p.hint', tr('Kokoro voices: Apache 2.0. Pocket TTS by Kyutai: CC BY 4.0. Supertonic 3 by Supertone: OpenRAIL-M. Kroko community models: CC BY-SA 4.0, by Banafo. Parakeet Ultra by Moondream and NVIDIA: CC BY 4.0.')),
    );
  }

  /** The downloaded models, and which of them can go. */
  voiceFiles(v, stt, tts, names) {
    const g = tts.german ?? {};
    const used = v.stt.engine === 'kroko' && !v.stt.krokoUrl ? this.sttKey(stt, v.stt) : null;
    const files = (stt.installedModels ?? []).map((key) => ({ name: tr('Speech recognition: {language}', { language: names[key] ?? key }), size: stt.modelSize ?? 156e6, path: `stt/models/${key}`, used: key === used }));
    if (stt.second?.installed) files.push({ name: tr('Correction (Parakeet)'), size: stt.second.size, path: 'stt/second', used: v.stt.secondPass !== false });
    if (g.installed) files.push({ name: tr('German voices ({name})', { name: g.name ?? '' }), size: g.size ?? 0, path: 'tts/german' });
    if (!files.length) return null;
    return h(
      'div.set-row',
      h('div.set-text', h('b', tr('Downloaded models')), h('span.hint', tr('They stay on the server until you delete them.'))),
      h(
        'ul.set-below.set-files',
        files.map((f) =>
          h(
            'li',
            h('span.grow', f.name),
            h('span.faint', tr('{mb} MB', { mb: Math.round(f.size / 1e6) })),
            f.used ? h('span.badge', tr('in use')) : h('button.icon-btn', { type: 'button', title: tr('Delete'), 'aria-label': `${tr('Delete')}: ${f.name}`, onclick: this.changeVoice(() => del(`/api/voice/${f.path}`)) }, icon('trash')),
          ),
        ),
      ),
    );
  }

  /** A button that downloads or deletes a model. */
  changeVoice(call) {
    return async (ev) => {
      ev.currentTarget.disabled = true;
      try {
        set('voice', (await call()).voice);
      } catch (err) {
        toastError(err);
        this.renderSoon();
      }
    };
  }

  sttBadge(stt, cfg) {
    if (cfg.engine !== 'kroko' || cfg.krokoUrl) return null;
    if (stt.available === false) return h('span.badge.bad', tr('unavailable'));
    if (stt.install) return h('span.badge.warn', tr('downloading…'));
    if (!stt.installed) return h('span.badge.warn', tr('not downloaded'));
    if (stt.loading) return h('span.badge.warn', tr('loading…'));
    if (stt.running) return h('span.badge.ok', tr('ready'));
    return h('span.badge', tr('loads when needed'));
  }

  sttModelPanel(stt, key, names) {
    if (stt.available === false) return h('div.callout.bad', stt.error ?? tr('The speech engine is not available on this machine.'));
    if (stt.install) return this.modelProgress(stt.install, names);
    if (stt.installed) return null;
    const mb = Math.round((stt.modelSize ?? 156e6) / 1e6);
    return this.downloadOffer(tr('Speech recognition for {language} has to be downloaded once ({mb} MB). Until then this browser listens, if it can.', { language: names[key] ?? key, mb }), () => post(`/api/voice/stt/models/${key}`));
  }

  /** What is missing, with the button that fetches it. */
  downloadOffer(text, call) {
    return h('div.callout.warn.set-offer', h('span', text), h('button.btn.primary', { type: 'button', onclick: this.changeVoice(call) }, icon('download'), tr('Download')));
  }

  /** The larger model that writes each finished stretch of speech again. */
  secondPassPanel(second, wanted, save) {
    return this.settingRow(
      'vo-second',
      tr('Correct the text after each pause'),
      tr('A larger model listens again and fixes mistakes. It needs about 1.3 GB of memory.'),
      h('input.toggle#vo-second', { type: 'checkbox', checked: wanted, onchange: (ev) => save({ stt: { secondPass: ev.target.checked } }) }),
      second.install
        ? this.progressBar('second', second.install, (q) => ({ pct: q.total ? percent(q) : 0, text: tr('Downloading Parakeet… {done} of {total} MB', megabytes(q)) }))
        : wanted && !second.installed
          ? this.downloadOffer(tr('It has to be downloaded once ({mb} MB).', { mb: Math.round(second.size / 1e6) }), () => post('/api/voice/stt/second'))
          : null,
      wanted && second.error ? h('div.callout.warn', second.error) : null,
    );
  }

  /** A download's progress, updated in place. `view(p)`: { pct, busy, text } of its state now. */
  progressBar(kind, p, view) {
    const bar = h('div.progress', h('span'));
    const label = h('div.progress-label');
    const el = h('div.install-progress', label, bar);
    const update = (q) => {
      const { pct, busy = false, text } = view(q);
      bar.firstChild.style.width = pct + '%';
      bar.classList.toggle('busy', busy);
      label.textContent = text;
    };
    update(p);
    this.installs[kind] = { el, update };
    return el;
  }

  modelProgress(p, langNames) {
    return this.progressBar('model', p, (q) => {
      const language = langNames[q.lang] ?? q.lang;
      const loading = q.phase === 'download';
      return {
        pct: loading && q.total ? percent(q) : 100,
        busy: !loading,
        text: loading ? tr('Downloading the {language} model… {done} of {total} MB', { language, ...megabytes(q) }) : tr('Unpacking the {language} model…', { language }),
      };
    });
  }

  /** The German voices: what is missing, and its download. */
  germanVoicePanel(g) {
    if (g.available === false) return h('div.callout.bad', tr('The German voice needs the optional packages; run "npm install" again.'));
    if (g.install) return this.ttsProgress(g.install);
    if (g.installed) return null;
    return this.downloadOffer(tr('This voice has to be downloaded once ({mb} MB). Until then the browser’s voice speaks.', { mb: Math.round((g.size ?? 0) / 1e6) }), () => post('/api/voice/tts/german'));
  }

  ttsProgress(p) {
    return this.progressBar('tts', p, (q) => ({ pct: q.total ? percent(q) : 0, text: tr('Downloading the German voices… {done} of {total} MB', megabytes(q)) }));
  }

  showProgress(kind, p) {
    if (this.section !== 'voice') return;
    const shown = this.installs[kind];
    if (p && shown?.el.isConnected) shown.update(p);
    else this.renderSoon();
  }

  // ------------------------------------------------------------ desktop app
  render_desktop() {
    const apps = this.desktopApps();
    if (inApp) return apps ?? h('p', tr('No PC with the desktop app is signed in.'));
    if (!inDesktopApp) return [this.desktopInstall(), apps];
    const u = state.desktopUpdate ?? {};
    const check = h('button.btn', { type: 'button', disabled: Boolean(u.checking || u.busy), onclick: () => checkDesktopUpdate({ force: true }) }, u.checking ? h('span.spin') : icon('refresh'), u.checking ? tr('Checking…') : tr('Check for updates'));
    const error = u.error ? h('div.callout.bad', { role: 'alert' }, u.error) : null;
    const installed = u.installed ? h('p.muted', tr('Installed: version {version}', { version: u.installed })) : null;
    if (!u.available) {
      const text = u.newest ? tr('Vicar is up to date.') : u.newest === null ? tr('This Vicar has no desktop app to hand out yet.') : null;
      return [h('div.section', text ? h('h2', text) : null, installed), error, check, apps];
    }
    return [
      h('div.section', h('h2', tr('Version {version} is available', { version: u.newest })), installed),
      error,
      u.byItself
        ? [
            h('p', staysSignedIn ? tr('Vicar downloads it and restarts. You stay signed in, and your agents keep working in the meantime.') : tr('Vicar downloads it and restarts. This time it still asks for the app password and maybe your Vicar password; later updates ask for neither. Your agents keep working in the meantime.')),
            h('div.row', h('button.btn.primary', { type: 'button', disabled: Boolean(u.busy), onclick: installDesktopUpdate }, u.busy ? h('span.spin') : icon('download'), u.busy ? tr('Updating…') : tr('Update and restart')), u.busy ? null : check),
          ]
        : null,
      // The app cannot do it itself, or it just did not work.
      !u.byItself || u.error
        ? [h('p', u.byItself ? tr('You can also update with the installer:') : tr('This version cannot update itself yet, so run the installer once. From then on there is a button here.')), this.installerSteps(u), u.byItself ? null : check]
        : null,
      apps,
    ];
  }

  /** In a browser: get the app onto this PC. */
  desktopInstall() {
    const u = state.desktopUpdate ?? {};
    const steps = u.newest ? this.installerSteps(u) : u.error ? h('div.callout.bad', { role: 'alert' }, u.error) : u.newest === undefined ? h('p.hint', tr('Loading…')) : h('p', tr('This Vicar has no desktop app to hand out yet.'));
    return h('div.section', h('h2', tr('Vicar on your Linux PC')), h('p', tr('Vicar in a window of its own, behind a password, for Linux on x86_64.')), steps);
  }

  installerSteps(u) {
    if (!u.installer) return u.secure ? null : h('p', tr('The desktop app only connects over https. Open this page over https first.'));
    const command = `sh ~/Downloads/${u.installer}`;
    return h(
      'ol.pair-steps',
      h('li', h('a.btn.primary', { href: '/api/app/desktop/installer' }, icon('download'), tr('Download the installer'))),
      h(
        'li',
        tr('Run it in a terminal on this PC. If your downloads go to another folder, change the path.'),
        h('code.pubkey', command),
        h('button.btn', { type: 'button', style: { marginTop: '8px' }, onclick: () => copy(command) }, icon('copy'), tr('Copy')),
      ),
      h('li', tr('Close Vicar if it is open as an app, and start it from the application menu.')),
    );
  }

  /** The PCs whose app signs in by itself, and the way to end that. */
  desktopApps() {
    const list = (state.devices ?? []).filter(isDesktop);
    if (!list.length) return null;
    return h(
      'div.section',
      { style: { marginTop: '28px' } },
      h('h2', tr('PCs that stay signed in')),
      h('p', tr('The app on them signs in to Vicar by itself after a restart. Remove a PC you no longer use or have lost.')),
      h(
        'div.device-list',
        list.map((d) =>
          h(
            'div.device-row',
            h(
              'div.device-head',
              h('div.grow', h('div.t', d.name), h('div.d', tr('signed in {when}', { when: timeAgo(d.created) }))),
              h(
                'button.icon-btn',
                {
                  type: 'button',
                  title: tr('Remove {name}', { name: d.name }),
                  'aria-label': tr('Remove {name}', { name: d.name }),
                  onclick: () =>
                    dialog(tr('Remove PC'), h('p', tr('Remove {name}? The app there is signed out at once and needs your Vicar password again.', { name: d.name })), {
                      submit: tr('Remove'),
                      danger: true,
                      onSubmit: () => del(`/api/devices/${d.id}`),
                    }),
                },
                icon('trash'),
              ),
            ),
          ),
        ),
      ),
    );
  }

  // ------------------------------------------------------------ notifications
  render_notifications() {
    const n = state.settings.notifications;
    const save = (patch) => saveSettings({ notifications: patch });
    const quiet = n.quiet ?? {};
    const saveQuiet = (patch) => save({ quiet: { ...patch, zone: ownZone() } }).catch(toastError);
    const time = (key, label) => h('div.field', h('label', { for: `quiet-${key}` }, label), h('input.input', { id: `quiet-${key}`, type: 'time', value: quiet[key], onchange: (ev) => ev.target.value && saveQuiet({ [key]: ev.target.value }) }));
    const browser = browserNotify();
    return [
      h('label.switch', h('input', { type: 'checkbox', checked: n.announceBlocked, onchange: (ev) => save({ announceBlocked: ev.target.checked }) }), tr('Tell me when an agent needs my input')),
      h('label.switch', h('input', { type: 'checkbox', checked: n.announceDone, onchange: (ev) => save({ announceDone: ev.target.checked }) }), tr('Tell me when an agent finishes')),
      h('div.field', { style: { marginTop: '16px' } }, h('label', tr('Who tells you')),
        h(
          'div.choice-list',
          [
            ['all', 'Vicar, for every agent', 'Vicar reads what each agent did or asks, tells you, and thinks along: what came out, what went wrong, what comes next. You only talk to Vicar. Recommended.'],
            ['tasks', 'Vicar, for tasks I gave through Vicar', 'Agents you started yourself only get a short notice. Uses fewer tokens.'],
            ['off', 'Only short notices', 'No model involved: "Claude is done", and questions read out as they are.'],
          ].map(([id, t, d]) =>
            h('button.choice' + (n.report === id ? '.on' : ''), { type: 'button', onclick: () => save({ report: id }) }, h('input', { type: 'radio', checked: n.report === id, tabindex: -1, 'aria-hidden': 'true' }), h('div', h('div.t', tr(t)), h('div.d', tr(d)))),
          ),
        ),
      ),
      inApp
        ? null
        : h(
            'div.section',
            h('h2', tr('In this browser')),
            h('label.switch', h('input', { type: 'checkbox', checked: browser === 'on', disabled: browser === 'denied' || browser === 'unsupported', onchange: (ev) => setBrowserNotify(ev.target.checked).then(() => this.render(), toastError) }), tr('Show notifications while Vicar is open in the background')),
            browser === 'denied' ? h('p', tr('The browser blocks them for this page. Allow them in its site settings.')) : browser === 'unsupported' ? h('p', tr('This browser cannot show them here (they need https or localhost).')) : null,
          ),
      h(
        'div.section',
        h('h2', tr('Quiet hours')),
        h('p', tr('Vicar does not speak up by itself then: no voice, no notifications on phones and in the browser. What you ask it is answered as always. Afterwards your phone gets the questions still open and one line about the rest.')),
        h('label.switch', h('input', { type: 'checkbox', checked: Boolean(quiet.enabled), onchange: (ev) => saveQuiet({ enabled: ev.target.checked }).then(() => this.render()) }), tr('Keep quiet hours')),
        quiet.enabled ? h('div.quiet-times', time('from', tr('From')), time('to', tr('Until'))) : null,
        quiet.enabled ? h('label.switch', h('input', { type: 'checkbox', checked: quiet.urgent !== false, onchange: (ev) => saveQuiet({ urgent: ev.target.checked }) }), tr('Questions that wait for my answer still come through')) : null,
      ),
    ];
  }

  // ------------------------------------------------------------ phone app
  render_phone() {
    const list = (state.devices ?? []).filter((d) => !isDesktop(d));
    if (!inApp && this.appInfo === undefined) {
      this.appInfo = null;
      get('/api/app')
        .then((info) => {
          this.appInfo = info;
          if (this.section === 'phone') this.renderSoon();
        })
        .catch(() => {});
    }
    const paired = h('div.section', h('h2', tr('Paired phones')), list.length ? h('div.device-list', list.map((d) => this.deviceRow(d))) : h('p', tr('No phone is paired yet.')));
    if (inApp) {
      return [
        inAndroidApp ? this.phoneUpdatePanel() : null,
        h(
          'div.section',
          h('h2', tr('App settings')),
          h('p', tr('What this phone is told about, the background connection, its name and unpairing.')),
          h('a.btn', { href: 'vicar-app://settings' }, icon('phone'), tr('Open app settings')),
        ),
        paired,
      ];
    }
    const pair = h(
      'div.section',
      h('h2', list.length ? tr('Pair another phone') : tr('Pair a phone')),
      h('p', tr('With the app installed: show a code here and scan it with the app.')),
      this.pairing ? this.pairingPanel(this.pairing) : h('button.btn' + (list.length ? '' : '.primary'), { type: 'button', onclick: () => this.startPairing() }, icon('plus'), tr('Pair a phone')),
    );
    const app = h(
      'div.section',
      h('h2', tr('Vicar on your phone')),
      h('p', tr('Vicar in your pocket, with a notification when an agent needs you or a task is done, also while the app is closed. The phone has to reach this machine: at home, or over your VPN.')),
      this.getAppPanel(),
    );
    // Once a phone is paired, it is what you come here for.
    return list.length ? [paired, pair, app] : [app, pair];
  }

  /** Inside the Android app: which version it is, and the newer one if there is one. */
  phoneUpdatePanel() {
    const u = state.phoneUpdate ?? {};
    const check = h('button.btn', { type: 'button', disabled: Boolean(u.checking), onclick: () => checkPhoneUpdate({ force: true }) }, u.checking ? h('span.spin') : icon('refresh'), u.checking ? tr('Checking…') : tr('Check for updates'));
    const error = u.error ? h('div.callout.bad', { role: 'alert' }, u.error) : null;
    const installed = u.installed ? h('p.muted', tr('Installed: version {version}', { version: u.installed })) : null;
    if (!u.available) {
      return h('div.section.phone-update', u.newest ? h('h2', tr('The app is up to date.')) : null, installed, error, check);
    }
    const mb = Math.round(u.size / 1e6);
    const label = u.byItself ? tr('Update app ({mb} MB)', { mb }) : tr('Download the Android app ({mb} MB)', { mb });
    const href = u.byItself ? 'vicar-app://update' : u.download;
    return h(
      'div.section.phone-update',
      h('h2', tr('Version {version} is available', { version: u.newest })),
      installed,
      error,
      u.byItself
        ? [
            h('p', tr('Vicar downloads and installs it; you see how far it is at the top. The first time, Android asks whether Vicar may install apps. Afterwards open Vicar again.')),
          ]
        : [
            h('p', tr('Your app is older and has no update button here yet, so install this version by hand once. It stays paired, and from then on it updates here with one tap.')),
            h(
              'ol.pair-steps',
              h('li', tr('Tap the button. Your browser opens; if it warns about Vicar’s certificate, continue anyway.')),
              h('li', tr('Open the downloaded file and tap “Update”. Android asks once whether the browser may install apps.')),
            ),
          ],
      h('div.row', href ? h('a.btn.primary', { href }, icon('download'), label) : null, check),
    );
  }

  /** Step 1: the app itself, as a download here and as a QR code for the phone. */
  getAppPanel() {
    const info = this.appInfo;
    const all = h('a', { href: 'https://github.com/XPlaySkillReal/Vicar/releases', target: '_blank', rel: 'noopener' }, tr('All downloads'));
    if (!info) return h('div.app-get', h('p.hint', tr('Loading…')));
    if (!info.android) {
      return h('div.app-get', h('div', h('h3', tr('Get the app')), h('p.hint', tr('This Vicar has no Android app to hand out yet (see app/README.md).'), ' ', all)));
    }
    // Phones reach Vicar under its network address, not "localhost".
    const local = /^(localhost|127\.|\[::1\])/.test(location.hostname);
    const address = local ? (info.addresses?.[0] ?? location.origin) : location.origin;
    if (this.appQr?.address !== address) {
      this.appQr = { address };
      get(`/api/app/qr?address=${encodeURIComponent(address)}`)
        .then((qr) => {
          this.appQr = { address, ...qr };
          if (this.section === 'phone') this.renderSoon();
        })
        .catch(() => {});
    }
    const phone = matchMedia('(pointer: coarse)').matches;
    return h(
      'div.app-get',
      !phone && this.appQr?.svg ? h('img.pair-qr', { src: `data:image/svg+xml;base64,${btoa(this.appQr.svg)}`, alt: tr('Download link for the Android app') }) : null,
      h(
        'div',
        h('h3', tr('Get the Android app')),
        h('p', phone ? tr('Download it, open the file and install it.') : tr('Scan the code with your Android phone, or download the app here.')),
        info.version ? h('p.hint', tr('Version {version}. If the app is already on your phone, install this one over it; it stays paired.', { version: info.version.name })) : null,
        h('a.btn.primary', { href: '/api/app/android.apk', download: 'vicar.apk' }, icon('download'), tr('Download the Android app ({mb} MB)', { mb: Math.round((info.size ?? 0) / 1e6) })),
        h(
          'p.hint',
          tr('Android asks once to allow installs from your browser. With Vicar’s own certificate the phone’s browser warns before the download; the app checks that certificate itself when you pair it.'),
        ),
      ),
    );
  }

  async startPairing(address) {
    try {
      const p = this.pairing?.code && !address ? this.pairing : await post('/api/devices/pairing', {});
      p.address = address ?? p.address ?? p.addresses[0] ?? location.origin;
      const qr = await get(`/api/devices/qr?address=${encodeURIComponent(p.address)}&code=${encodeURIComponent(p.code)}`);
      this.pairing = { ...p, ...qr, error: null, devicesBefore: (state.devices ?? []).map((d) => d.id) };
    } catch (err) {
      if (this.pairing) this.pairing = { ...this.pairing, error: err.message };
      else toastError(err);
    }
    this.renderSoon();
  }

  pairingPanel(p) {
    const fp = p.fingerprint ? p.fingerprint.match(/.{4}/g).join(' ') : null;
    return h(
      'div.pair-panel',
      p.svg ? h('img.pair-qr', { src: `data:image/svg+xml;base64,${btoa(p.svg)}`, alt: tr('Pairing code for the Vicar app') }) : null,
      h(
        'div.grow',
        h('ol.pair-steps', h('li', tr('Install the Vicar app and open it.')), h('li', tr('Tap “Scan code” and point the camera here.'))),
        h(
          'div.field',
          h('label', tr('Address the phone uses')),
          h(
            'select.input',
            { onchange: (ev) => (ev.target.value === '\u0000' ? this.askAddress() : this.startPairing(ev.target.value)) },
            [...new Set([...p.addresses, p.address])].map((a) => h('option', { value: a, selected: a === p.address }, a)),
            h('option', { value: '\u0000' }, tr('Another address…')),
          ),
          h('span.hint', tr('Pick the one your phone can reach, e.g. your VPN address.')),
        ),
        p.error ? h('div.callout.bad', p.error) : null,
        h('p.hint', tr('Or enter it in the app by hand: address {address}, code {code}.', { address: p.address, code: p.code })),
        fp
          ? h('p.hint', tr('Certificate fingerprint (the app checks it): {fp}', { fp }))
          : h('div.callout.warn', tr('Vicar runs without TLS: the phone would connect unencrypted. Only do this at home or over a VPN.')),
        h('p.hint', tr('The code works once and expires after 10 minutes.')),
        h('button.btn', { type: 'button', onclick: () => ((this.pairing = null), this.renderSoon()) }, tr('Done')),
      ),
    );
  }

  askAddress() {
    const value = prompt(tr('Address of Vicar as the phone sees it, like https://192.168.0.10:3077'), this.pairing?.address ?? location.origin);
    if (value) this.startPairing(value.trim().replace(/\/+$/, ''));
    else this.renderSoon();
  }

  /** A phone that was just paired closes the code. */
  onDevices(list) {
    if (!this.pairing) return;
    const fresh = (list ?? []).find((d) => !isDesktop(d) && !this.pairing.devicesBefore.includes(d.id));
    if (!fresh) return;
    this.pairing = null;
    toast(tr('{name} is paired.', { name: fresh.name }));
    this.renderSoon();
  }

  deviceRow(d) {
    const notify = (key, label) =>
      h(
        'label.switch',
        h('input', {
          type: 'checkbox',
          checked: d.notify[key],
          onchange: (ev) => put(`/api/devices/${d.id}`, { notify: { [key]: ev.target.checked } }).catch(toastError),
        }),
        label,
      );
    return h(
      'div.device-row',
      h(
        'div.device-head',
        h(
          'div.grow',
          h('div.t', d.name, ' ', d.connected ? h('span.badge.ok', tr('connected')) : h('span.badge', tr('not connected'))),
          h('div.d', tr('{platform}, paired {when}', { platform: d.platform === 'ios' ? 'iOS' : d.platform === 'android' ? 'Android' : tr('phone'), when: timeAgo(d.created) })),
        ),
        h(
          'button.btn.small',
          {
            type: 'button',
            disabled: !d.connected,
            title: d.connected ? '' : tr('Open the Vicar app on it once.'),
            onclick: () => post('/api/notify/test', { device: d.id }).then(() => toast(tr('Sent.'), { timeout: 1500 })).catch(toastError),
          },
          tr('Send a test'),
        ),
        h(
          'button.icon-btn',
          {
            type: 'button',
            title: tr('Unpair {name}', { name: d.name }),
            'aria-label': tr('Unpair {name}', { name: d.name }),
            onclick: () =>
              dialog(tr('Unpair phone'), h('p', tr('Unpair {name}? It stops getting notifications and has to be paired again.', { name: d.name })), {
                submit: tr('Unpair'),
                danger: true,
                onSubmit: () => del(`/api/devices/${d.id}`),
              }),
          },
          icon('trash'),
        ),
      ),
      h(
        'div.device-notify',
        notify('attention', tr('An agent or Vicar needs my answer')),
        notify('tasks', tr('A task I gave is finished')),
        notify('agents', tr('Any agent finished its turn')),
        notify('replies', tr('Vicar answered')),
        notify('whileOpen', tr('Also while the app is open')),
      ),
    );
  }

  // ------------------------------------------------------------ appearance
  render_appearance() {
    const cur = state.settings.ui.theme;
    return [
      h(
        'div.field',
        h('label', 'Language / Sprache'),
        h(
          'div.segmented',
          Object.entries(LANGUAGES).map(([code, { name }]) =>
            h('button', { type: 'button', class: getLanguage() === code ? 'on' : '', onclick: () => saveSettings({ language: code }).catch(toastError) }, name),
          ),
        ),
        h('span.hint', tr('Interface, speech recognition, spoken replies and yes/no. The page reloads.')),
      ),
      h(
        'div.themes',
        THEMES.map(([id, name, desc]) =>
          h(
            'button.theme-card' + (cur === id ? '.on' : ''),
            {
              type: 'button',
              'data-theme': id,
              onclick: async () => {
                applyTheme(id);
                await saveSettings({ ui: { theme: id } });
              },
            },
            h(
              'div.swatch',
              { style: { background: 'var(--bg)' } },
              h('div.a', { style: { background: 'var(--bg-sunken)' } }),
              h('div.b', h('i', { style: { background: 'var(--text)', width: '70%' } }), h('i', { style: { background: 'var(--text-faint)', width: '50%' } }), h('i', { style: { background: 'var(--accent)', width: '35%' } })),
            ),
            h('div.name', tr(name), h('div.faint', { style: { fontWeight: 400, fontSize: '12px' } }, tr(desc))),
          ),
        ),
      ),
    ];
  }

  // ------------------------------------------------------------ security
  lock() {
    dialog(tr('Lock Vicar'), h('p', tr('You need your password to go on afterwards.')), {
      submit: tr('Lock now'),
      danger: true,
      onSubmit: async () => {
        await post('/api/lock');
        location.reload();
      },
    });
  }

  signOutEverywhere() {
    const phones = h('input', { type: 'checkbox', checked: true });
    dialog(tr('Sign out everywhere'), h('div', h('p', tr('All other browsers and desktop apps have to sign in again.')), h('label.row', { style: { gap: '8px' } }, phones, tr('Unpair all phones too'))), {
      submit: tr('Sign out everywhere'),
      danger: true,
      onSubmit: async () => {
        await post('/api/logout-everywhere', { phones: phones.checked });
        staySignedIn();
        toast(tr('Signed out everywhere else.'));
      },
    });
  }

  certificateNote() {
    const c = state.boot?.certificate;
    if (!c?.soon) return null;
    const days = Math.max(0, c.days);
    return h(
      'div.callout.bad',
      c.own
        ? tr('Vicar’s certificate ends in {n} days. Run "vicar renew-certificate" on the server and restart Vicar; phones then have to pair again.', { n: days })
        : tr('Your certificate ends in {n} days.', { n: days }),
    );
  }

  render_security() {
    const cur = h('input.input', { type: 'password', autocomplete: 'current-password' });
    const next = h('input.input', { type: 'password', autocomplete: 'new-password', minLength: 10 });
    const msg = h('div');
    const phones = h('input', { type: 'checkbox' });
    return [
      this.certificateNote(),
      h(
        'div.callout',
        tr('Your password never leaves this server and is not stored. It derives the key (scrypt) that encrypts the vault with AES-256-GCM: SSH keys, passwords, host keys. After a restart, Vicar stays locked until you sign in, or a paired phone or desktop app opens it with its own key.'),
      ),
      h(
        'form',
        {
          style: { maxWidth: '380px' },
          onsubmit: async (ev) => {
            ev.preventDefault();
            try {
              await post('/api/password', { current: cur.value, next: next.value, phones: phones.checked });
              staySignedIn();
              clear(msg, h('div.callout', tr('Password changed. Other devices were signed out.')));
              cur.value = next.value = '';
            } catch (err) {
              clear(msg, h('div.callout.bad', err.message));
            }
          },
        },
        h('div.field', h('label', tr('Current password')), cur),
        h('div.field', h('label', tr('New password')), next, h('span.hint', tr('At least 10 characters.'))),
        h('label.row', { style: { gap: '8px', marginBottom: '12px' } }, phones, tr('Unpair all phones too')),
        msg,
        h('button.btn.primary', { type: 'submit' }, tr('Change password')),
      ),
      h('h3', tr('Sign out everywhere')),
      h('p.muted', tr('Ends every other sign-in at once, for example after losing a device. This browser stays signed in.')),
      h('button.btn', { type: 'button', onclick: () => this.signOutEverywhere() }, icon('logout'), tr('Sign out everywhere')),
      h('h3', tr('Lock Vicar')),
      h('p.muted', tr('Closes the vault and signs out every browser, this one too. Machines connected over SSH drop out, and paired phones need the password once, until you sign in again. Agents keep running.')),
      h('button.btn', { type: 'button', onclick: () => this.lock() }, tr('Lock now')),
    ];
  }
}
