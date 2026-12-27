import { h, clear, icon, timeAgo, clockTime } from '../dom.js';
import { get, post, put, del } from '../api.js';
import { state, set, on, inApp } from '../store.js';
import { browserNotify, setBrowserNotify } from '../browser-notify.js';
import { saveSettings, applyTheme } from '../main.js';
import { toast, toastError } from '../toast.js';
import { dialog } from '../dialog.js';
import { copy } from '../clipboard.js';
import { ownZone } from '../clock.js';
import { askSchedule, dayName } from './new-session.js';
import { addRemote, removeRemote, testRemote } from './remote-machine.js';
import { chainButton, planList } from './plan-list.js';
import { getLanguage, LANGUAGES, tr } from '../i18n.js';

const SECTIONS = [
  ['machines', 'Machines'],
  ['orchestrator', 'Orchestrator'],
  ['sessions', 'New sessions'],
  ['schedules', 'Scheduled tasks'],
  ['voice', 'Voice'],
  ['notifications', 'Notifications'],
  ['phone', 'Phone app'],
  ['appearance', 'Appearance'],
  ['security', 'Security'],
];

const THEMES = [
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
  schedules: ['schedules', 'plans'],
  voice: ['settings', 'voice'],
  notifications: ['settings'],
  phone: ['devices'],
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
  return def.socketPath || `${tr('local herdr')}${def.session ? ` (${tr('session {name}', { name: def.session })})` : ''}`;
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
      ...['settings', 'schedules', 'plans', 'voice', 'fleet', 'machines', 'orchestrator', 'devices'].map((key) => on(key, () => USES[this.section].includes(key) && this.renderSoon())),
      on('devices', (list) => this.onDevices(list)),
      on('voiceInstall', (p) => this.showProgress('model', p)),
      on('ttsInstall', (p) => this.showProgress('tts', p)),
    ];
    document.body.append(this.backdrop);
    this.show(section);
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
          m?.version ? h('div.faint', { style: { fontSize: '12px' } }, `herdr ${m.version}`) : null,
          m?.error ? h('div.err', m.error) : null,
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
      h('p.muted', { style: { marginTop: 0 } }, tr('Vicar connects to herdr on each machine and shows every agent session running there. Connection details are stored encrypted with your password.')),
      local ? card({ id: 'local', label: local.label, kind: 'local' }, local) : null,
      state.machines.map((def) => card(def, live.get(def.id))),
      state.fleet.tree.filter((m) => m.kind === 'remote').map((m) => card(m, m)),
      h('div.row', { style: { marginTop: '16px' } }, h('button.btn.primary', { onclick: () => this.machineDialog() }, icon('plus'), tr('Add machine')), h('button.btn', { onclick: () => addRemote() }, icon('plus'), tr('Add machine without herdr'))),
    ];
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
    dialog(tr('Remove machine'), h('p', tr('Remove {name}? Its sessions disappear from Vicar; nothing changes on the machine.', { name: def.label })), {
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
      session: h('input.input', { value: m.session ?? '', placeholder: tr('default') }),
      socketPath: h('input.input', { value: m.socketPath ?? '', placeholder: tr('found automatically') }),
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
      session: f.session.value,
      socketPath: f.socketPath.value,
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
          ['local', tr('This server')],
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
      } else if (kind === 'openssh') {
        fields = [
          h('div.callout', tr('Uses the ssh command and ~/.ssh/config of the user running Vicar, like '), h('code', 'herdr --remote'), tr('. Keys and host checks are handled by OpenSSH.')),
          h('div.field', h('label', tr('SSH target')), f.target),
          h('div.field', { style: { maxWidth: '140px' } }, h('label', tr('Port (optional)')), f.port),
          h('button.btn.small', { type: 'button', onclick: () => importHerdr() }, tr('Pick from herdr machines')),
        ];
      } else {
        fields = [h('div.callout', tr('Another herdr instance on this server, for example a named session.')), h('div.field', h('label', tr('Socket path (optional)')), f.socketPath)];
      }
      clear(
        body,
        h('div.field', h('label', tr('Name')), f.label),
        h('div.field', h('label', tr('How to connect')), kindSeg),
        fields,
        h('div.field', { style: { maxWidth: '260px', marginTop: '12px' } }, h('label', tr('herdr session (optional)')), f.session, h('span.hint', tr('Leave empty for the default session.'))),
      );
    };

    const importHerdr = async () => {
      const list = await get('/api/herdr/saved-machines');
      if (!list.length) return toast(tr('herdr has no saved machines on this server.'));
      const pick = list[0];
      f.target.value = pick.target;
      if (!f.label.value) f.label.value = pick.label;
      if (pick.session) f.session.value = pick.session;
      toast(list.length > 1 ? tr('Filled in {name}. {n} more are saved in herdr.', { name: pick.label, n: list.length - 1 }) : tr('Filled in {name}.', { name: pick.label }));
    };

    const test = async () => {
      clear(result, h('div.callout', tr('Connecting…')));
      try {
        const r = await post('/api/machines/test', collect());
        if (r.ok) {
          clear(result, h('div.callout', h('strong', tr('Connected. ')), tr('herdr {version}, agent sessions: {n}.', { version: r.version ?? '', n: r.agents })));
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
    const save = (patch) => saveSettings({ orchestrator: patch }).catch((err) => toastError(err));
    const input = (value, onchange, props = {}) => h('input.input', { value: value ?? '', onchange: (ev) => onchange(ev.target.value), ...props });
    const select = (value, options, onchange) =>
      h('select.input', { onchange: (ev) => onchange(ev.target.value) }, options.map(([v, label, disabled]) => h('option', { value: v, selected: v === value, disabled: Boolean(disabled) }, label)));

    const machineId = o.machine || 'local';
    const info = this.agentInfo?.machineId === machineId ? this.agentInfo : null;
    if (!info && !this.agentLoading) this.loadAgents(machineId);
    const machines = info?.machines ?? this.agentInfo?.machines ?? [{ id: 'local', label: tr('this computer'), local: true, online: true, usable: true }];
    const machineLabel = machines.find((m) => m.id === machineId)?.label ?? machineId;
    const kinds = info?.kinds ?? [];
    const agent = o.agent || 'auto';
    // Agents worth listing: installed or in use there, plus the one picked.
    const shown = kinds.filter((k) => k.installed || k.used || k.kind === agent);

    const badge = (k) => {
      if (k.installed === false) return h('span.badge', tr('not installed'));
      if (k.signedIn === false) return h('span.badge.warn', tr('not signed in'));
      if (k.used) return h('span.badge.ok', k.used === 1 ? tr('1 session there') : tr('{n} sessions there', { n: k.used }));
      if (k.signedIn) return h('span.badge.ok', tr('signed in'));
      return h('span.badge.ok', tr('installed'));
    };
    const choice = (on, onclick, title, desc, extra) =>
      h(
        'button.choice' + (on ? '.on' : ''),
        { type: 'button', onclick },
        h('input', { type: 'radio', checked: on, tabindex: -1, 'aria-hidden': 'true' }),
        h('div.grow', h('div.t', title, extra ? h('span', { style: { marginLeft: '8px' } }, extra) : null), desc ? h('div.d', desc) : null),
      );

    const running = srv.brain && !srv.brainError;
    const autoDesc = !info
      ? tr('Checking which agents are installed…')
      : agent === 'auto' && running
        ? tr('Now: {brain}.', { brain: srv.brain })
        : tr('The agent this machine already uses most, otherwise the first one installed.');

    const statusLine = srv.brainStarting
      ? h('div.callout', tr('Starting the orchestrator agent…'))
      : srv.brainError
        ? h('div.callout.warn', srv.brainError)
        : running
          ? h(
              'div.callout.ok',
              h('span', tr('Running: {brain}, in the herdr workspace "Vicar". ', { brain: srv.brain })),
              srv.brainSession ? h('a', { href: `#/s/${encodeURIComponent(srv.brainSession)}`, onclick: () => this.close() }, tr('Open its terminal')) : null,
            )
          : null;

    return [
      h(
        'div.section',
        h('h2', tr('Who thinks')),
        h(
          'p',
          tr('The orchestrator is a coding agent of your choice, running in its own herdr session and signed in with your own account. Vicar types what you say into it and it answers through the `vicar` command. No API key, no adapter: any agent herdr knows works.'),
        ),
      ),
      statusLine,
      h(
        'div.grid2',
        h(
          'div.field',
          h('label', tr('Runs on')),
          select(
            machineId,
            machines.map((m) => [
              m.id,
              m.local ? `${m.label} (${tr('where Vicar runs')})` : `${m.label}${m.usable ? (m.online ? '' : ' (offline)') : ` (${tr('needs Vicar’s SSH')})`}`,
              !m.usable,
            ]),
            (v) => {
              this.agentInfo = null;
              save({ machine: v });
            },
          ),
          h('span.hint', tr('A server works if Vicar connects to it with its own SSH; the agent there needs curl to reach Vicar.')),
        ),
        h('div.field', h('label', ' '), h('button.btn', { type: 'button', onclick: () => this.loadAgents(machineId, true) }, icon('refresh'), this.agentLoading ? tr('Checking…') : tr('Check again'))),
      ),
      info?.error ? h('div.callout.bad', info.error) : null,
      h(
        'div.choice-list',
        choice(agent === 'auto', () => save({ agent: 'auto' }), tr('Automatic'), autoDesc, h('span.badge.accent', tr('recommended'))),
        shown.map((k) => choice(agent === k.kind, () => save({ agent: k.kind }), k.label, k.signedIn === false && k.login ? tr('Sign in on {machine} first: {command}', { machine: machineLabel, command: k.login }) : null, badge(k))),
      ),
      info && !shown.length ? h('p.hint', tr('No coding agent found on {machine}. Install one there (Claude Code, Codex, OpenCode, pi, …) and sign in.', { machine: machineLabel })) : null,
      state.boot?.presets?.harnesses?.[agent === 'auto' ? srv.brainKind : agent]?.free
        ? h('div.callout.warn', tr('This agent runs every command without asking, and can read your files and reach the network. What other agents write could mislead it. Claude Code asks for everything except Vicar’s own command.'))
        : null,
      this.modelField(machineId, agent === 'auto' ? srv.brainKind : agent, kinds, o, save),
      h(
        'details.more',
        h('summary', tr('Another agent')),
        h(
          'div.field',
          { style: { maxWidth: '360px' } },
          h('label', tr('herdr agent kind')),
          select(
            agent,
            [['auto', tr('Automatic')], ...kinds.map((k) => [k.kind, `${k.label}${k.installed === false ? ` (${tr('not found')})` : ''}`])],
            (v) => save({ agent: v }),
          ),
          h('span.hint', tr('Every agent herdr recognises. Vicar starts it with `herdr agent start`.')),
        ),
      ),
      h('div.section', { style: { marginTop: '24px' } }),
      h(
        'div.grid2',
        h('div.field', h('label', tr('Extra start options')), input(o.args, (v) => save({ args: v.trim() }), { placeholder: tr('e.g. --verbose') }), h('span.hint', tr('Added to the agent’s command line. Changing them restarts it.'))),
        h('div.field', h('label', tr('Reply language')), input(o.language, (v) => save({ language: v }), { placeholder: 'English' }), h('span.hint', tr('Pick a voice that speaks it, too.'))),
      ),
      h('label.switch', h('input', { type: 'checkbox', checked: o.confirmDangerous, onchange: (ev) => save({ confirmDangerous: ev.target.checked }) }), tr('Ask before risky actions (closing sessions, answering prompts, running commands)')),
      h(
        'div.row',
        { style: { marginTop: '16px' } },
        h(
          'button.btn',
          {
            type: 'button',
            onclick: () =>
              post('/api/conversation/new', {})
                .then(() => toast(tr('The next message starts a fresh orchestrator agent.'), { timeout: 2500 }))
                .catch((err) => toastError(err)),
          },
          icon('refresh'),
          tr('Restart the orchestrator agent'),
        ),
        h('span.hint', tr('Closes its session; the next message starts it fresh (memory is kept).')),
      ),
    ];
  }

  /** Which model the orchestrator agent uses: its default, one it lists, or any name. */
  modelField(machineId, kind, kinds, o, save) {
    if (!kind) return h('p.hint', tr('Pick an agent above to choose its model.'));
    const label = kinds.find((k) => k.kind === kind)?.label ?? kind;
    if (kinds.length && kinds.find((k) => k.kind === kind)?.model === false) {
      return h('p.hint', tr('{agent} picks its model itself: set it in its own settings, or with the extra start options below.', { agent: label }));
    }
    const key = `${machineId}:${kind}`;
    const info = this.modelInfo?.key === key ? this.modelInfo : null;
    if (!info && this.modelLoading !== key) this.loadModels(machineId, kind);
    const current = String(o.models?.[kind] ?? '');
    const models = info?.models ?? [];
    const listed = models.some((m) => m.id === current);
    const typing = this.modelTyping === key || (current && info && !listed);
    const pick = (v) => {
      if (v === '\u0000other') {
        this.modelTyping = key;
        this.renderSoon();
        return;
      }
      this.modelTyping = null;
      save({ models: { [kind]: v } });
    };
    const options = [
      ['', tr('The agent’s default')],
      ...models.map((m) => [m.id, m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id]),
      ...(current && !listed ? [[current, current]] : []),
      ['\u0000other', tr('Another model…')],
    ];
    return h(
      'div.grid2',
      h(
        'div.field',
        h('label', tr('Model for {agent}', { agent: label })),
        h('select.input', { onchange: (ev) => pick(ev.target.value) }, options.map(([v, text]) => h('option', { value: v, selected: v === current && !(typing && v === '') }, text))),
        typing
          ? h('input.input', {
              value: current,
              placeholder: info?.hint ?? tr('model name'),
              style: { marginTop: '8px' },
              onchange: (ev) => save({ models: { [kind]: ev.target.value.trim() } }),
            })
          : null,
        h('span.hint', info?.error ? tr('Could not list the models: {error}', { error: info.error }) : tr('Changing it restarts the orchestrator agent (memory is kept).')),
      ),
      info?.canList
        ? h('div.field', h('label', ' '), h('button.btn', { type: 'button', onclick: () => this.loadModels(machineId, kind, true) }, icon('refresh'), this.modelLoading === key ? tr('Checking…') : tr('List models again')))
        : null,
    );
  }

  async loadModels(machineId, kind, refresh = false) {
    const key = `${machineId}:${kind}`;
    this.modelLoading = key;
    if (refresh) this.renderSoon();
    try {
      const res = await get(`/api/orchestrator/models?machine=${encodeURIComponent(machineId)}&kind=${encodeURIComponent(kind)}${refresh ? '&refresh=1' : ''}`);
      this.modelInfo = { key, ...res };
    } catch (err) {
      this.modelInfo = { key, models: [], error: err.message };
    } finally {
      if (this.modelLoading === key) this.modelLoading = null;
      if (this.section === 'orchestrator') this.renderSoon();
    }
  }

  // ------------------------------------------------------------ new sessions
  /** Which agent, model and effort level a session gets when you name none. */
  render_sessions() {
    const cfg = state.settings.sessions ?? { agent: '', models: {}, efforts: {} };
    const machineId = state.settings.orchestrator.machine || 'local';
    const info = this.agentInfo?.machineId === machineId ? this.agentInfo : null;
    if (!info && !this.agentLoading) this.loadAgents(machineId);
    const kinds = info?.kinds ?? [];
    const save = (patch) => saveSettings({ sessions: patch }).then(() => this.renderSoon()).catch((err) => toastError(err));
    const here = (k) => k.installed || k.used || k.kind === cfg.agent || cfg.models[k.kind] || cfg.efforts[k.kind];
    const head = h(
      'div.section',
      h('h2', tr('New sessions')),
      h('p', tr('What the orchestrator starts when you do not say which agent, model or effort level you want. What you name always wins.')),
    );
    if (!info) return [head, h('p.hint', tr('Checking which agents are installed…'))];
    const row = (k) => {
      const list = `models-${k.kind}`;
      const models = h('datalist', { id: list }, k.suggest.map((m) => h('option', { value: m.id })));
      let asked = false;
      const load = async () => {
        if (asked || !k.canList || !k.installed) return;
        asked = true;
        const res = await get(`/api/orchestrator/models?machine=${encodeURIComponent(machineId)}&kind=${encodeURIComponent(k.kind)}`).catch(() => null);
        if (res) clear(models, res.models.map((m) => h('option', { value: m.id }, m.label && m.label !== m.id ? m.label : null)));
      };
      const model = h('input.input', {
        value: cfg.models[k.kind] ?? '',
        list,
        placeholder: k.hint ? `${tr('The agent’s default')} (${k.hint})` : tr('The agent’s default'),
        'aria-label': tr('Model for {agent}', { agent: k.label }),
        onfocus: load,
        onchange: (ev) => save({ models: { [k.kind]: ev.target.value.trim() } }),
      });
      const level = cfg.efforts[k.kind] ?? '';
      const noModel = k.effortNeedsModel && !cfg.models[k.kind];
      const effort = k.efforts.length
        ? h(
            'select.input',
            { 'aria-label': tr('Effort level for {agent}', { agent: k.label }), disabled: noModel, title: noModel ? tr('Pick a model first.') : null, onchange: (ev) => save({ efforts: { [k.kind]: ev.target.value } }) },
            [['', tr('Default level')], ...k.efforts.map((e) => [e, e])].map(([v, text]) => h('option', { value: v, selected: v === level }, text)),
          )
        : h('span.hint', tr('Level is part of the model name'));
      return h('div.agent-row', h('strong', k.label), model, effort, models);
    };
    const others = kinds.filter((k) => !here(k));
    return [
      head,
      info.error ? h('div.callout.bad', info.error) : null,
      h(
        'div.field',
        { style: { maxWidth: '360px' } },
        h('label', { for: 'default-agent' }, tr('Default agent')),
        h(
          'select.input#default-agent',
          { onchange: (ev) => save({ agent: ev.target.value }) },
          [['', tr('The one the machine uses most')], ...kinds.map((k) => [k.kind, k.installed ? k.label : `${k.label} (${tr('not found')})`])].map(([v, text]) => h('option', { value: v, selected: v === cfg.agent }, text)),
        ),
      ),
      h('label.switch', h('input', { type: 'checkbox', checked: Boolean(cfg.continueAfterLimit), onchange: (ev) => save({ continueAfterLimit: ev.target.checked }) }), tr('After a usage limit resets, tell agents that stopped at it to continue')),
      h('p.hint', tr('Without you, so it uses your next limit, too. Off: a stopped session offers it with a button.')),
      h('div.label', tr('Model and effort level per agent')),
      kinds.filter(here).map(row),
      others.length ? h('details.more', h('summary', tr('Other agents')), others.map(row)) : null,
      h('p.hint', tr('Which levels work depends on the model. Sessions that already run keep theirs.')),
    ];
  }

  async loadAgents(machineId, refresh = false) {
    this.agentLoading = true;
    if (refresh) this.renderSoon();
    try {
      const res = await get(`/api/orchestrator/options?machine=${encodeURIComponent(machineId)}${refresh ? '&refresh=1' : ''}`);
      this.agentInfo = { machineId, ...res };
    } catch (err) {
      this.agentInfo = { machineId, machines: this.agentInfo?.machines, kinds: [], error: err.message };
    } finally {
      this.agentLoading = false;
      if (this.section === 'orchestrator' || this.section === 'sessions') this.renderSoon();
    }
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
        h('p', german ? tr('Supertonic speaks German {host}: a small voice model with ten voices, downloaded once.', { host }) : tr('Kokoro is a small open voice model (Apache 2.0) that speaks {host}.', { host })),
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
          h('span.hint', tr('The orchestrator answers in it, and a voice for it speaks: Kokoro for English, Supertonic for German.')),
        ),
        h(
          'div.field',
          h('label', tr('Voice engine')),
          h(
            'select.input',
            { onchange: (ev) => save({ tts: { engine: ev.target.value } }) },
            h('option', { value: 'server', selected: v.tts.engine === 'server' }, german ? tr('Supertonic (natural, {host})', { host }) : tr('Kokoro (natural, {host})', { host })),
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
[true, false].map((female) =>
                  h(
                    'optgroup',
                    { label: female ? tr('Female voices') : tr('Male voices') },
                    (g.voices ?? []).filter((x) => x.female === female).map((x) => h('option', { value: x.id, selected: g.voice === x.id }, female ? tr('Female {n}', { n: x.n }) : tr('Male {n}', { n: x.n }))),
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
      h('p.faint', { style: { fontSize: '13px', marginTop: '16px' } }, tr('Kokoro voices: Apache 2.0. Supertonic 3 by Supertone: OpenRAIL-M. Kroko community models: CC BY-SA 4.0, by Banafo.')),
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
              'span.chip',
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

  // ------------------------------------------------------------ scheduled tasks
  render_schedules() {
    const list = state.schedules ?? [];
    const act = (fn) => async (ev) => {
      ev.currentTarget.disabled = true;
      await fn().catch(toastError);
      this.render();
    };
    const STATES = { started: 'Started', skipped: 'Skipped', failed: 'Failed' };
    return [
      h('div.section', h('p', tr('Vicar gives an agent a task at a set time, for example every morning: run the tests and report. You hear the result like that of any other task.')), h('p', tr('At most one run a day for each. A run is skipped while the last one still works or waits for you, when its usage limit is nearly used up, or when Vicar was off at the time. Three failures in a row pause it.'))),
      list.map((s) =>
        h(
          'div.machine-card.sched',
          h('div.row', h('strong.grow', `${s.time} · ${s.days.length === 7 ? tr('every day') : [...s.days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => dayName(d)).join(', ')}`), h('label.switch', h('input', { type: 'checkbox', checked: s.enabled, onchange: act(() => put(`/api/schedules/${s.id}`, { enabled: !s.enabled })) }), tr('On'))),
          h('div.sched-what', s.prompt),
          h('div.faint', [s.cwd, state.fleet.tree.find((m) => m.id === s.machine)?.label].filter(Boolean).join(' · ')),
          s.last ? h(s.last.state === 'started' ? 'div.faint' : 'div.err', [tr('Last: {state}, {when}', { state: tr(STATES[s.last.state]), when: clockTime(s.last.at) }), s.last.text].filter(Boolean).join(' · ')) : null,
          h(
            'div.row',
            h('button.btn.small', { type: 'button', disabled: s.running, onclick: act(() => post(`/api/schedules/${s.id}/run`)) }, tr('Run now')),
            h('button.btn.small', { type: 'button', onclick: () => askSchedule(s) }, tr('Edit')),
            h('button.btn.small', { type: 'button', onclick: () => dialog(tr('Delete this scheduled task?'), h('p', s.prompt.slice(0, 200)), { submit: tr('Delete'), danger: true, onSubmit: () => del(`/api/schedules/${s.id}`) }) }, tr('Delete')),
          ),
        ),
      ),
      h('button.btn.primary', { type: 'button', onclick: () => askSchedule() }, icon('plus'), tr('New scheduled task')),
      h('div.section', h('h2', tr('Planned')), h('p', tr('Tell Vicar what should happen later: at a time, again and again, when a server is reachable again, or when an agent is done.')), state.plans.length ? planList() : h('p.faint', tr('Nothing is planned.')), chainButton()),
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
