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
import { checkDesktopUpdate, inDesktopApp, installDesktopUpdate } from '../desktop.js';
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
  ...(inDesktopApp ? [['desktop', 'Desktop app']] : []),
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
  phone: ['devices'],
  desktop: ['desktopUpdate'],
  appearance: ['settings'],
  security: [],
};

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
      ...['settings', 'voice', 'fleet', 'machines', 'orchestrator', 'devices', 'desktopUpdate'].map((key) => on(key, () => USES[this.section].includes(key) && this.renderSoon())),
      on('machineInstall', (_v, msg) => this.onInstall(msg)),
      on('devices', (list) => this.onDevices(list)),
      on('voiceInstall', (p) => this.showProgress('model', p)),
      on('secondInstall', (p) => this.showProgress('second', p)),
      on('ttsInstall', (p) => this.showProgress('tts', p)),
    ];
    document.body.append(this.backdrop);
    this.show(section);
    if (section === 'desktop') checkDesktopUpdate();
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
    this.title.textContent = tr(SECTIONS.find(([id]) => id === section)?.[1] ?? '');
    this.render();
  }

  renderSoon() {
    // Don't re-render while the user is typing in a field.
    if (this.content.contains(document.activeElement) && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
    clearTimeout(this.t);
    this.t = setTimeout(() => this.render(), 50);
  }

  render() {
    const fn = this[`render_${this.section}`];
    const scroll = this.content.scrollTop;
    clear(this.content, fn.call(this));
    this.content.scrollTop = scroll;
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
    const status = srv.brainStarting ? h('div.callout', tr('Starting the orchestrator agent…')) : srv.brainError ? h('div.callout.warn', srv.brainError) : srv.brain ? h('div.callout.ok', tr('Running: {brain}.', { brain: srv.brain })) : null;
    return [
      h('div.section', h('p', tr('The orchestrator is a coding agent of your choice, signed in with your own account. It has no hands of its own: it can only start and steer threads, remember things and plan. No API key.'))),
      status,
      h(
        'div.grid2',
        h('div.field', h('label', { for: 'or-machine' }, tr('Runs on')), select('or-machine', machineId, state.fleet.tree.filter((m) => m.kind !== 'remote').map((m) => [m.id, m.status === 'online' ? m.label : `${m.label} (${tr('offline')})`]), (v) => save({ machine: v }))),
        h('div.field', h('label', { for: 'or-agent' }, tr('Agent')), select('or-agent', agent, [['auto', tr('Automatic')], ...agents.map((a) => [a.id, a.installed ? (a.signedIn === false ? `${a.label} (${tr('not signed in')})` : a.label) : `${a.label} (${tr('not installed')})`, !a.installed])], (v) => save({ agent: v }))),
        now ? h('div.field', h('label', { for: 'or-model' }, tr('Model for {agent}', { agent: agentName(now) })), select('or-model', o.models?.[now] ?? '', modelChoices(agents, now, o.models?.[now]), (v) => save({ models: { [now]: v } })), h('span.hint', tr('A small, quick model is enough: the work is done by the agents it starts.'))) : null,
        h('div.field', h('label', { for: 'or-lang' }, tr('Reply language')), h('input.input#or-lang', { value: o.language ?? '', placeholder: 'English', onchange: (ev) => save({ language: ev.target.value }) }), h('span.hint', tr('Pick a voice that speaks it, too.'))),
      ),
      loading ? h('p.hint', tr('Checking which agents are installed…')) : usable.length ? null : h('div.callout.warn', tr('No coding agent found there. Install one (Claude Code, Codex, Antigravity or OpenCode) and sign in.')),
      h('label.switch', h('input', { type: 'checkbox', checked: Boolean(o.ultra), onchange: (ev) => save({ ultra: ev.target.checked }) }), tr('Ultra: carries jobs through to a checked result by itself')),
      h('p.hint', tr('It cuts your request into parts, starts agents in copies of the project, answers them, runs the tests and has another agent review everything. You are asked before a merge and for whatever cannot be undone. This uses clearly more of your agents’ limits.')),
      h('label.switch', h('input', { type: 'checkbox', checked: o.confirmDangerous, onchange: (ev) => save({ confirmDangerous: ev.target.checked }) }), tr('Ask before risky actions (deleting threads, allowing what agents ask for, running commands)')),
      h('div.row', { style: { marginTop: '16px' } }, h('button.btn', { type: 'button', onclick: () => post('/api/conversation/new', {}).then(() => toast(tr('The next message starts a new conversation.'), { timeout: 2500 }), toastError) }, icon('refresh'), tr('New conversation')), h('span.hint', tr('Memory is kept.'))),
    ];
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
    const st = state.voice ?? { stt: {}, tts: {} };
    const save = (patch) => saveSettings({ voice: patch }).catch((err) => toastError(err));
    const langNames = { en: tr('English'), de: tr('German'), fr: tr('French'), es: tr('Spanish'), it: tr('Italian'), nl: tr('Dutch'), pt: tr('Portuguese'), sv: tr('Swedish'), tr: tr('Turkish'), he: tr('Hebrew') };
    const sttInstalled = st.stt.installedModels ?? [];
    // Kroko models by key: "de" (fast) and "de-accurate".
    const sttModels = st.stt.models ?? [];
    const sttVariant = v.stt.model === 'accurate' ? 'accurate' : 'fast';
    const keyFor = (l, variant = sttVariant) => (variant === 'accurate' && sttModels.includes(`${l}-accurate`) ? `${l}-accurate` : l);
    const modelNames = { ...langNames };
    for (const k of sttModels) if (k.endsWith('-accurate')) modelNames[k] = tr('{language} (accurate)', { language: langNames[k.slice(0, -9)] ?? k });
    const hasAccurate = sttModels.includes(`${v.stt.language}-accurate`);
    const needed = (key) => (sttInstalled.includes(key) ? '' : ` (${tr('download needed')})`);
    // The language Vicar speaks: its own setting, else the app's.
    const reply = String(state.settings.orchestrator?.language ?? '').trim().toLowerCase();
    const spoken = v.tts.language === 'en' || v.tts.language === 'de' ? v.tts.language : /^(german|deutsch)\b/.test(reply) ? 'de' : /^english\b/.test(reply) ? 'en' : getLanguage();
    const german = spoken === 'de';
    const g = st.tts.german ?? { voices: [] };
    const ttsState = st.tts.error ? h('span.badge.bad', tr('unavailable')) : st.tts.ready ? h('span.badge.ok', tr('ready')) : st.tts.loading ? h('span.badge.warn', tr('loading…')) : null;
    const host = st.stt.host ? tr('on {machine}', { machine: st.stt.host }) : tr('on this machine');
    return [
      h(
        'div.section',
        h('h2', tr('Listening '), this.sttBadge(st.stt, v.stt)),
        h('p', tr('Kroko turns your speech into text {host}, the machine Vicar runs on, in real time. Your audio never leaves it.', { host })),
      ),
      h(
        'div.grid2',
        h(
          'div.field',
          h('label', tr('Recognizer')),
          h(
            'select.input',
            { onchange: (ev) => save({ stt: { engine: ev.target.value } }) },
            h('option', { value: 'kroko', selected: v.stt.engine === 'kroko' }, `Kroko (${host})`),
            h('option', { value: 'browser', selected: v.stt.engine === 'browser' }, tr('Browser speech recognition')),
          ),
        ),
        h(
          'div.field',
          h('label', tr('Language you speak')),
          h(
            'select.input',
            { onchange: (ev) => save({ stt: { language: ev.target.value } }) },
            Object.entries(langNames).map(([k, n]) =>
              h('option', { value: k, selected: v.stt.language === k }, n + (v.stt.engine === 'kroko' && !v.stt.krokoUrl && !sttInstalled.includes(keyFor(k)) ? ` (${tr('download needed')})` : '')),
            ),
          ),
        ),
      ),
      v.stt.engine === 'kroko' && !v.stt.krokoUrl
        ? h(
            'div.field',
            { style: { marginTop: '12px' } },
            h('label', tr('Speech model')),
            h(
              'select.input',
              { onchange: (ev) => save({ stt: { model: ev.target.value } }) },
              h('option', { value: 'fast', selected: sttVariant === 'fast' }, tr('Fast: the words show up while you speak') + needed(keyFor(v.stt.language, 'fast'))),
              hasAccurate ? h('option', { value: 'accurate', selected: sttVariant === 'accurate' }, tr('Accurate: more context, the words show up about a second later') + needed(keyFor(v.stt.language, 'accurate'))) : null,
            ),
            h(
              'span.hint',
              hasAccurate
                ? tr('Two free Kroko models of the same size (156 MB), each downloaded once. Accurate listens to longer stretches at a time, so it has more context per word, and its text shows up a little later.')
                : tr('For {language} there is only the fast model.', { language: langNames[v.stt.language] ?? v.stt.language }),
            ),
          )
        : null,
      v.stt.engine === 'kroko' && !v.stt.krokoUrl ? this.sttModelPanel(st.stt, keyFor(v.stt.language), modelNames) : null,
      v.stt.engine === 'kroko' && !v.stt.krokoUrl && st.stt.available !== false && st.stt.second?.languages.includes(v.stt.language) ? this.secondPassPanel(st.stt.second, v.stt.secondPass !== false, save) : null,
      st.stt.error && v.stt.engine === 'kroko' && st.stt.available !== false ? h('div.callout.bad', st.stt.error) : null,
      h(
        'details.more',
        { open: Boolean(v.stt.krokoUrl) },
        h('summary', tr('Use an external Kroko server instead')),
        h(
          'div.field',
          h('label', tr('Kroko WebSocket URL')),
          h('input.input', { value: v.stt.krokoUrl, placeholder: 'wss://host:6006', onchange: (ev) => save({ stt: { krokoUrl: ev.target.value.trim() } }) }),
          h('span.hint', tr('Leave empty to run Kroko inside Vicar.')),
        ),
      ),

      h(
        'div.section',
        { style: { marginTop: '24px' } },
        h('h2', tr('Speaking '), ttsState),
        h('p', german ? tr('German is spoken {host} by one of two voice models, each downloaded once: Pocket TTS, or Supertonic with ten voices. Pick one and play a sample.', { host }) : tr('Kokoro is a small open voice model (Apache 2.0) that speaks {host}.', { host })),
      ),
      h(
        'div.grid2',
        h(
          'div.field',
          h('label', tr('Answers in')),
          h(
            'select.input',
            { onchange: (ev) => save({ tts: { language: ev.target.value } }) },
            h('option', { value: '', selected: !v.tts.language }, tr('The app’s language ({language})', { language: LANGUAGES[getLanguage()]?.name ?? getLanguage() })),
            h('option', { value: 'en', selected: v.tts.language === 'en' }, 'English'),
            h('option', { value: 'de', selected: v.tts.language === 'de' }, 'Deutsch'),
          ),
          h('span.hint', tr('The orchestrator answers in it, and a voice for it speaks: Kokoro for English, Pocket TTS or Supertonic for German.')),
        ),
        h(
          'div.field',
          h('label', tr('Voice engine')),
          h(
            'select.input',
            { onchange: (ev) => save({ tts: { engine: ev.target.value } }) },
            h('option', { value: 'server', selected: v.tts.engine === 'server' }, german ? tr('{name} (natural, {host})', { name: g.name ?? '', host }) : tr('Kokoro (natural, {host})', { host })),
            h('option', { value: 'browser', selected: v.tts.engine === 'browser' }, tr("Browser's built-in voice")),
            h('option', { value: 'off', selected: v.tts.engine === 'off' }, tr('Off (text only)')),
          ),
        ),
        german
          ? h(
              'div.field',
              h('label', tr('Voice')),
              h(
                'select.input',
                { onchange: (ev) => save({ tts: { voiceDe: ev.target.value } }) },
                h(
                  'optgroup',
                  { label: 'Pocket TTS' },
                  (g.voices ?? []).filter((x) => x.model === 'pocket').map((x) => h('option', { value: x.id, selected: g.voice === x.id }, `${x.label} (${x.female ? tr('female') : tr('male')})`)),
                ),
                [true, false].map((female) =>
                  h(
                    'optgroup',
                    { label: `Supertonic: ${female ? tr('Female voices') : tr('Male voices')}` },
                    (g.voices ?? []).filter((x) => x.model !== 'pocket' && x.female === female).map((x) => h('option', { value: x.id, selected: g.voice === x.id }, female ? tr('Female {n}', { n: x.n }) : tr('Male {n}', { n: x.n }))),
                  ),
                ),
              ),
            )
          : h('div.field', h('label', tr('Voice')), h('select.input', { onchange: (ev) => save({ tts: { voice: ev.target.value } }) }, (st.tts.voices ?? []).map((x) => h('option', { value: x.id, selected: v.tts.voice === x.id }, x.label)))),
      ),
      german && v.tts.engine === 'server' ? this.germanVoicePanel(g) : null,
      h(
        'div.grid2',
        h('div.field', h('label', tr('Speed {n}×', { n: Number(v.tts.speed).toFixed(2) })), h('input', { type: 'range', min: 0.8, max: 1.4, step: 0.05, value: v.tts.speed, onchange: (ev) => save({ tts: { speed: Number(ev.target.value) } }) })),
        german
          ? null
          : h(
              'div.field',
              h('label', tr('Model precision')),
              h(
                'select.input',
                { onchange: (ev) => save({ tts: { dtype: ev.target.value } }) },
                h('option', { value: 'fp32', selected: v.tts.dtype === 'fp32' }, tr('Full (fastest on most CPUs, ~900 MB RAM)')),
                h('option', { value: 'q8', selected: v.tts.dtype === 'q8' }, tr('Compact (~500 MB RAM, slower)')),
              ),
            ),
      ),
      h(
        'div.field',
        h('label', tr('Free the speech models when unused')),
        h(
          'select.input',
          { onchange: (ev) => save({ unloadAfterMinutes: Number(ev.target.value) }) },
          [
            [5, tr('After 5 minutes')],
            [15, tr('After 15 minutes')],
            [60, tr('After an hour')],
            [0, tr('Never (always ready, uses the most memory)')],
          ].map(([m, label]) => h('option', { value: m, selected: Number(v.unloadAfterMinutes ?? 15) === m }, label)),
        ),
        h('span.hint', tr('They load when you open Vicar and take a few seconds to come back.')),
      ),
      st.tts.error ? h('div.callout.bad', st.tts.error) : null,
      h('button.btn', { type: 'button', onclick: () => post('/api/voice/test') }, icon('speaker'), tr('Play a sample')),
      h('p.faint', { style: { fontSize: '13px', marginTop: '16px' } }, tr('Kokoro voices: Apache 2.0. Pocket TTS by Kyutai: CC BY 4.0. Supertonic 3 by Supertone: OpenRAIL-M. Kroko community models: CC BY-SA 4.0, by Banafo. Parakeet Ultra by Moondream and NVIDIA: CC BY 4.0.')),
    ];
  }

  sttBadge(stt, cfg) {
    if (cfg.engine !== 'kroko') return null;
    if (cfg.krokoUrl) return h('span.badge', tr('external'));
    if (stt.available === false) return h('span.badge.bad', tr('unavailable'));
    if (stt.install) return h('span.badge.warn', tr('downloading…'));
    if (!stt.installed) return h('span.badge.warn', tr('not downloaded'));
    if (stt.loading) return h('span.badge.warn', tr('loading…'));
    if (stt.running) return h('span.badge.ok', tr('ready'));
    return h('span.badge', tr('idle'));
  }

  sttModelPanel(stt, lang, langNames) {
    if (stt.available === false) return h('div.callout.bad', stt.error ?? tr('The speech engine is not available on this machine.'));
    const mb = Math.round((stt.modelSize ?? 156e6) / 1e6);
    const installing = stt.install;
    const panel = h('div.model-panel');
    if (installing) {
      panel.append(this.modelProgress(installing, langNames));
    } else if (!stt.installed) {
      panel.append(
        h(
          'div.callout.warn',
          h('div', tr("The {language} speech model is not on this machine yet ({mb} MB, downloaded once from Hugging Face). Until then, Vicar uses the browser's recognizer where available.", { language: langNames[lang] ?? lang, mb })),
          h(
            'button.btn.primary',
            {
              type: 'button',
              style: { marginTop: '10px' },
              onclick: async (ev) => {
                ev.currentTarget.disabled = true;
                try {
                  const res = await post(`/api/voice/stt/models/${lang}`);
                  set('voice', res.voice);
                } catch (err) {
                  toastError(err);
                }
              },
            },
            icon('download'),
            tr('Download {language} model', { language: langNames[lang] ?? lang }),
          ),
        ),
      );
    }
    const others = (stt.installedModels ?? []).filter((l) => l !== lang);
    if (stt.installedModels?.length) {
      panel.append(
        h(
          'div.model-list',
          h('span.faint', tr('Downloaded: ')),
          stt.installedModels.map((l) =>
            h(
              'span.lang-chip',
              langNames[l] ?? l,
              others.includes(l)
                ? h(
                    'button.chip-x',
                    {
                      type: 'button',
                      title: tr('Delete the {language} model', { language: langNames[l] ?? l }),
                      'aria-label': tr('Delete the {language} model', { language: langNames[l] ?? l }),
                      onclick: async () => {
                        try {
                          const res = await del(`/api/voice/stt/models/${l}`);
                          set('voice', res.voice);
                        } catch (err) {
                          toastError(err);
                        }
                      },
                    },
                    '×',
                  )
                : null,
            ),
          ),
        ),
      );
    }
    return panel;
  }

  /** The larger model that writes each finished stretch of speech again. */
  secondPassPanel(second, wanted, save) {
    const size = { mb: Math.round(second.size / 1e6) };
    const change = (call) => async (ev) => {
      ev.currentTarget.disabled = true;
      try {
        set('voice', (await call()).voice);
      } catch (err) {
        toastError(err);
        this.renderSoon();
      }
    };
    return h(
      'div.field',
      { style: { marginTop: '12px' } },
      h('label.switch', h('input', { type: 'checkbox', checked: wanted, onchange: (ev) => save({ stt: { secondPass: ev.target.checked } }) }), tr('Second pass: Parakeet writes what you said again, more accurately')),
      h('span.hint', tr('Kroko shows the words while you speak. After each pause Parakeet, a larger model on the same machine, hears the whole stretch and corrects it. It is downloaded once ({mb} MB) and uses about 1.3 GB of memory while loaded.', size)),
      second.install
        ? this.progressBar('second', second.install, (q) => ({ pct: q.total ? percent(q) : 0, text: tr('Downloading Parakeet… {done} of {total} MB', megabytes(q)) }))
        : wanted && !second.installed
          ? h('div', h('button.btn', { type: 'button', onclick: change(() => post('/api/voice/stt/second')) }, icon('download'), tr('Download Parakeet')))
          : !wanted && second.installed
            ? h('div', h('button.btn.small.ghost', { type: 'button', onclick: change(() => del('/api/voice/stt/second')) }, icon('trash'), tr('Delete Parakeet ({mb} MB)', size)))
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

  /** German voices: download the chosen one, show progress, delete others. */
  germanVoicePanel(g) {
    if (g.available === false) return h('div.callout.bad', tr('The German voice needs the optional packages; run "npm install" again.'));
    const change = (call) => async (ev) => {
      ev.currentTarget.disabled = true;
      try {
        set('voice', (await call()).voice);
      } catch (err) {
        toastError(err);
        this.renderSoon();
      }
    };
    const mb = Math.round((g.size ?? 0) / 1e6);
    if (g.install) return h('div.model-panel', this.ttsProgress(g.install));
    if (g.installed) {
      return h(
        'div.model-panel.row',
        h('span.hint', tr('The German voices are on this machine ({mb} MB).', { mb })),
        h('button.btn.small.ghost', { type: 'button', onclick: change(() => del('/api/voice/tts/german')) }, icon('trash'), tr('Delete')),
      );
    }
    return h(
      'div.model-panel',
      h(
        'div.callout.warn',
        h('div', tr("The German voices are not on this machine yet ({mb} MB, downloaded once from Hugging Face). Until then, the browser's voice speaks.", { mb })),
        h('button.btn.primary', { type: 'button', style: { marginTop: '10px' }, onclick: change(() => post('/api/voice/tts/german')) }, icon('download'), tr('Download the voices')),
      ),
    );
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
    const u = state.desktopUpdate ?? {};
    const check = h('button.btn', { type: 'button', disabled: Boolean(u.checking || u.busy), onclick: () => checkDesktopUpdate({ force: true }) }, u.checking ? h('span.spin') : icon('refresh'), u.checking ? tr('Checking…') : tr('Check for updates'));
    const error = u.error ? h('div.callout.bad', { role: 'alert' }, u.error) : null;
    const installed = u.installed ? h('p.muted', tr('Installed: version {version}', { version: u.installed })) : null;
    if (!u.available) {
      const text = u.newest ? tr('Vicar is up to date.') : u.command ? tr('This Vicar has no desktop app to hand out yet.') : null;
      return [h('div.section', text ? h('h2', text) : null, installed), error, check];
    }
    return [
      h('div.section', h('h2', tr('Version {version} is available', { version: u.newest })), installed),
      error,
      u.byItself
        ? [
            h('p', tr('Vicar downloads it, restarts and asks for your app password. Your agents keep working in the meantime.')),
            h('div.row', h('button.btn.primary', { type: 'button', disabled: Boolean(u.busy), onclick: installDesktopUpdate }, u.busy ? h('span.spin') : icon('download'), u.busy ? tr('Updating…') : tr('Update and restart')), u.busy ? null : check),
          ]
        : null,
      // The app cannot do it itself, or it just did not work.
      u.command && (!u.byItself || u.error)
        ? [
            h('p', u.byItself ? tr('You can also update in a terminal on this PC. Then close Vicar and open it again:') : tr('This version cannot update itself yet. Run this once in a terminal on this PC, then close Vicar and open it again. From then on there is a button here.')),
            h('code.pubkey', u.command),
            h('div.row', { style: { marginTop: '8px' } }, h('button.btn', { type: 'button', onclick: () => copy(u.command) }, icon('copy'), tr('Copy')), u.byItself ? null : check),
          ]
        : null,
    ];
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
    const list = state.devices ?? [];
    if (this.appInfo === undefined) {
      this.appInfo = null;
      get('/api/app')
        .then((info) => {
          this.appInfo = info;
          if (this.section === 'phone') this.renderSoon();
        })
        .catch(() => {});
    }
    return [
      h(
        'div.section',
        h('h2', tr('Vicar on your phone')),
        h(
          'p',
          tr('The Vicar app shows Vicar on your phone and tells you when an agent needs you or a task is done, also while the app is closed. It keeps its own quiet connection to Vicar, so the phone has to reach this machine: at home, or over your VPN.'),
        ),
      ),
      inApp
        ? h(
            'div.pair-panel',
            h('p', tr('You are in the Vicar app. What this phone is told about, the background connection and unpairing are in the app’s own settings.')),
            h('a.btn.primary', { href: 'vicar-app://settings' }, icon('phone'), tr('App settings')),
          )
        : null,
      inApp ? null : this.getAppPanel(),
      inApp ? null : h('div.section', { style: { marginTop: '24px' } }, h('h2', tr('Pair a phone'))),
      this.pairing ? this.pairingPanel(this.pairing) : inApp ? null : h('button.btn.primary', { type: 'button', onclick: () => this.startPairing() }, icon('plus'), tr('Pair a phone')),
      h('div.section', { style: { marginTop: '24px' } }, h('h2', tr('Paired phones'))),
      list.length ? h('div.device-list', list.map((d) => this.deviceRow(d))) : h('p.hint', tr('No phone is paired yet.')),
    ];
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
        h('a.btn.primary', { href: '/api/app/android.apk', download: 'vicar.apk' }, icon('download'), tr('Download the Android app ({mb} MB)', { mb: Math.round((info.size ?? 0) / 1e6) })),
        h(
          'p.hint',
          tr('Android asks once to allow installs from your browser. With Vicar’s own certificate the phone’s browser warns before the download; the app checks that certificate itself when you pair it.'),
          ' ',
          all,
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
    const fresh = (list ?? []).find((d) => !this.pairing.devicesBefore.includes(d.id));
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
    dialog(tr('Sign out everywhere'), h('div', h('p', tr('All other browsers have to sign in again.')), h('label.row', { style: { gap: '8px' } }, phones, tr('Unpair all phones too'))), {
      submit: tr('Sign out everywhere'),
      danger: true,
      onSubmit: async () => {
        await post('/api/logout-everywhere', { phones: phones.checked });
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
        tr('Your password never leaves this server and is not stored. It derives the key (scrypt) that encrypts the vault with AES-256-GCM: SSH keys, passwords, host keys. After a restart, Vicar stays locked until you sign in, or a paired phone opens it with its own key.'),
      ),
      h(
        'form',
        {
          style: { maxWidth: '380px' },
          onsubmit: async (ev) => {
            ev.preventDefault();
            try {
              await post('/api/password', { current: cur.value, next: next.value, phones: phones.checked });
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
