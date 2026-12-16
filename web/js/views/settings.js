import { h, clear, icon } from '../dom.js';
import { get, post, put, del } from '../api.js';
import { state, set, on } from '../store.js';
import { saveSettings, applyTheme } from '../main.js';
import { toast, toastError } from '../toast.js';
import { getLanguage, LANGUAGES, tr } from '../i18n.js';

const SECTIONS = [
  ['machines', 'Machines'],
  ['orchestrator', 'Orchestrator'],
  ['voice', 'Voice'],
  ['notifications', 'Notifications'],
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
  voice: ['settings', 'voice'],
  notifications: ['settings'],
  appearance: ['settings'],
  security: [],
};

let open = null;

export function openSettings(section = 'machines') {
  if (open) return open.show(section);
  open = new SettingsModal(section);
}

class SettingsModal {
  constructor(section) {
    this.section = section;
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
      ...['settings', 'voice', 'fleet', 'machines', 'orchestrator'].map((key) => on(key, () => USES[this.section].includes(key) && this.renderSoon())),
      on('voiceInstall', (p) => this.showInstallProgress(p)),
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
      const desc =
        def.kind === 'ssh' ? `${def.username}@${def.host}${def.port !== 22 ? ':' + def.port : ''}` : def.kind === 'openssh' ? `ssh ${def.target}` : def.socketPath || `${tr('local herdr')}${def.session ? ` (${tr('session {name}', { name: def.session })})` : ''}`;
      const untrusted = m?.errorCode === 'HOSTKEY_UNTRUSTED' && m.seenHostKey;
      return h(
        'div.machine-card',
        h(`span.dot.${status}`),
        h(
          'div',
          { style: { minWidth: 0 } },
          h('div', h('strong', def.label), ' ', h('span.faint', desc)),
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
      h('div.row', { style: { marginTop: '16px' } }, h('button.btn.primary', { onclick: () => this.machineDialog() }, icon('plus'), tr('Add machine'))),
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
    if (!confirm(tr('Remove {name}? Its sessions disappear from Vicar; nothing changes on the machine.', { name: def.label }))) return;
    await del(`/api/machines/${def.id}`);
    await this.refreshMachines();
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
        h('button.btn.small', { type: 'button', style: { marginTop: '6px' }, onclick: () => navigator.clipboard?.writeText(line).then(() => toast(tr('Copied.'), { timeout: 1500 })) }, tr('Copy')),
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
        h('div.field', h('label', tr('Extra start options')), input(o.args, (v) => save({ args: v.trim() }), { placeholder: tr('e.g. --model haiku') }), h('span.hint', tr('Added to the agent’s command line. Changing them restarts it.'))),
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
      if (this.section === 'orchestrator') this.renderSoon();
    }
  }

  // ------------------------------------------------------------ voice
  render_voice() {
    const v = state.settings.voice;
    const st = state.voice ?? { stt: {}, tts: {} };
    const save = (patch) => saveSettings({ voice: patch });
    const langNames = { en: tr('English'), de: tr('German'), fr: tr('French'), es: tr('Spanish'), it: tr('Italian'), nl: tr('Dutch'), pt: tr('Portuguese'), sv: tr('Swedish'), tr: tr('Turkish'), he: tr('Hebrew') };
    const sttInstalled = st.stt.installedLanguages ?? [];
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
              h('option', { value: k, selected: v.stt.language === k }, n + (v.stt.engine === 'kroko' && !v.stt.krokoUrl && !sttInstalled.includes(k) ? ` (${tr('download needed')})` : '')),
            ),
          ),
        ),
      ),
      v.stt.engine === 'kroko' && !v.stt.krokoUrl ? this.sttModelPanel(st.stt, v.stt.language, langNames) : null,
      st.stt.error && v.stt.engine === 'kroko' && st.stt.available !== false ? h('div.callout.bad', st.stt.error) : null,
      h(
        'details.more',
        { open: Boolean(v.stt.krokoUrl) },
        h('summary', tr('Use an external Kroko server instead')),
        h(
          'div.field',
          h('label', tr('Kroko WebSocket URL')),
          h('input.input', { value: v.stt.krokoUrl, placeholder: 'ws://host:6006', onchange: (ev) => save({ stt: { krokoUrl: ev.target.value.trim() } }) }),
          h('span.hint', tr('Leave empty to run Kroko inside Vicar.')),
        ),
      ),

      h('div.section', { style: { marginTop: '24px' } }, h('h2', tr('Speaking '), ttsState), h('p', tr('Kokoro is a small open voice model (Apache 2.0) that speaks {host}.', { host }))),
      v.tts.engine === 'kokoro' && getLanguage() !== 'en' ? h('div.callout', tr("Kokoro speaks English only. In German mode the browser's voice is used.")) : null,
      h(
        'div.grid2',
        h(
          'div.field',
          h('label', tr('Voice engine')),
          h(
            'select.input',
            { onchange: (ev) => save({ tts: { engine: ev.target.value } }) },
            h('option', { value: 'kokoro', selected: v.tts.engine === 'kokoro' }, tr('Kokoro (natural, {host})', { host })),
            h('option', { value: 'browser', selected: v.tts.engine === 'browser' }, tr("Browser's built-in voice")),
            h('option', { value: 'off', selected: v.tts.engine === 'off' }, tr('Off (text only)')),
          ),
        ),
        h('div.field', h('label', tr('Voice')), h('select.input', { onchange: (ev) => save({ tts: { voice: ev.target.value } }) }, (st.tts.voices ?? []).map((x) => h('option', { value: x.id, selected: v.tts.voice === x.id }, x.label)))),
      ),
      h(
        'div.grid2',
        h('div.field', h('label', tr('Speed {n}×', { n: Number(v.tts.speed).toFixed(2) })), h('input', { type: 'range', min: 0.8, max: 1.4, step: 0.05, value: v.tts.speed, onchange: (ev) => save({ tts: { speed: Number(ev.target.value) } }) })),
        h(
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
      h('p.faint', { style: { fontSize: '13px', marginTop: '16px' } }, tr('Kokoro voices: Apache 2.0. Kroko community models: CC BY-SA 4.0, by Banafo.')),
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
      panel.append(this.progressBar(installing, langNames));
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
    const others = (stt.installedLanguages ?? []).filter((l) => l !== lang);
    if (stt.installedLanguages?.length) {
      panel.append(
        h(
          'div.model-list',
          h('span.faint', tr('Downloaded: ')),
          stt.installedLanguages.map((l) =>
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

  progressBar(p, langNames) {
    const bar = h('div.progress', h('span'));
    const label = h('div.progress-label');
    const wrap = h('div.install-progress', label, bar);
    wrap.update = (q) => {
      const pct = q.phase === 'download' && q.total ? Math.min(100, Math.round((q.done / q.total) * 100)) : 100;
      bar.firstChild.style.width = pct + '%';
      bar.classList.toggle('busy', q.phase !== 'download');
      label.textContent =
        q.phase === 'download'
          ? tr('Downloading the {language} model… {done} of {total} MB', { language: langNames[q.lang] ?? q.lang, done: Math.round(q.done / 1e6), total: Math.round(q.total / 1e6) })
          : tr('Unpacking the {language} model…', { language: langNames[q.lang] ?? q.lang });
    };
    wrap.update(p);
    this.installEl = wrap;
    return wrap;
  }

  showInstallProgress(p) {
    if (this.section !== 'voice') return;
    if (p && this.installEl?.isConnected) this.installEl.update(p);
    else this.renderSoon();
  }

  // ------------------------------------------------------------ notifications
  render_notifications() {
    const n = state.settings.notifications;
    const save = (patch) => saveSettings({ notifications: patch });
    return [
      h('label.switch', h('input', { type: 'checkbox', checked: n.announceBlocked, onchange: (ev) => save({ announceBlocked: ev.target.checked }) }), tr('Tell me when an agent needs my input')),
      h('label.switch', h('input', { type: 'checkbox', checked: n.announceDone, onchange: (ev) => save({ announceDone: ev.target.checked }) }), tr('Tell me when an agent finishes')),
      h('div.field', { style: { marginTop: '16px' } }, h('label', tr('Spoken summaries')),
        h(
          'div.choice-list',
          [
            ['tasks', 'For tasks I gave through Vicar', 'Vicar reads the result and tells you what came out. Recommended.'],
            ['all', 'For every agent', 'Uses more tokens: one short orchestrator turn per finished agent.'],
            ['off', 'Never', 'Only a short notice, no model involved.'],
          ].map(([id, t, d]) =>
            h('button.choice' + (n.summarize === id ? '.on' : ''), { type: 'button', onclick: () => save({ summarize: id }) }, h('input', { type: 'radio', checked: n.summarize === id, tabindex: -1, 'aria-hidden': 'true' }), h('div', h('div.t', tr(t)), h('div.d', tr(d)))),
          ),
        ),
      ),
    ];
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
  render_security() {
    const cur = h('input.input', { type: 'password', autocomplete: 'current-password' });
    const next = h('input.input', { type: 'password', autocomplete: 'new-password', minLength: 10 });
    const msg = h('div');
    return [
      h(
        'div.callout',
        tr('Your password never leaves this server and is not stored. It derives the key (scrypt) that encrypts the vault with AES-256-GCM: SSH keys, passwords, host keys. After a restart, Vicar stays locked until you sign in.'),
      ),
      h(
        'form',
        {
          style: { maxWidth: '380px' },
          onsubmit: async (ev) => {
            ev.preventDefault();
            try {
              await post('/api/password', { current: cur.value, next: next.value });
              clear(msg, h('div.callout', tr('Password changed. Other devices were signed out.')));
              cur.value = next.value = '';
            } catch (err) {
              clear(msg, h('div.callout.bad', err.message));
            }
          },
        },
        h('div.field', h('label', tr('Current password')), cur),
        h('div.field', h('label', tr('New password')), next, h('span.hint', tr('At least 10 characters.'))),
        msg,
        h('button.btn.primary', { type: 'submit' }, tr('Change password')),
      ),
    ];
  }
}
