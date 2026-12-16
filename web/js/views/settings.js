import { h, clear, icon } from '../dom.js';
import { get, post, put, del } from '../api.js';
import { state, set, on } from '../store.js';
import { saveSettings, applyTheme } from '../main.js';
import { toast } from '../toast.js';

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

let open = null;

export function openSettings(section = 'machines') {
  if (open) return open.show(section);
  open = new SettingsModal(section);
}

class SettingsModal {
  constructor(section) {
    this.section = section;
    this.nav = h('nav.modal-nav', h('h3', 'Settings'));
    this.title = h('h4');
    this.content = h('div.modal-content');
    this.backdrop = h(
      'div.modal-backdrop',
      { onclick: (ev) => ev.target === this.backdrop && this.close() },
      h(
        'div.modal',
        { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Settings' },
        this.nav,
        h(
          'div.modal-body',
          h('div.modal-head', this.title, h('button.icon-btn', { onclick: () => this.close(), 'aria-label': 'Close settings' }, icon('close'))),
          this.content,
        ),
      ),
    );
    this.onKey = (ev) => ev.key === 'Escape' && !document.querySelector('.dialog') && this.close();
    window.addEventListener('keydown', this.onKey);
    this.unsubs = [
      on(['settings', 'voice', 'fleet', 'machines', 'secrets', 'vicarKey'], () => this.renderSoon()),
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
      h('h3', 'Settings'),
      SECTIONS.map(([id, label]) => h('button.nav-item' + (id === section ? '.active' : ''), { onclick: () => this.show(id) }, label)),
    );
    this.title.textContent = SECTIONS.find(([id]) => id === section)?.[1] ?? '';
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
        def.kind === 'ssh' ? `${def.username}@${def.host}${def.port !== 22 ? ':' + def.port : ''}` : def.kind === 'openssh' ? `ssh ${def.target}` : def.socketPath || `local herdr${def.session ? ` (session ${def.session})` : ''}`;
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
                'First connection. The server identifies itself with ',
                h('code', m.seenHostKey),
                '. If that matches the server (',
                h('code', 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'),
                '), trust it.',
                h('div', { style: { marginTop: '8px' } }, h('button.btn.small.primary', { onclick: () => this.trust(def.id, m.seenHostKey) }, 'Trust this server')),
              )
            : null,
        ),
        def.id === 'local'
          ? h('span.badge', 'this server')
          : h(
              'div.row',
              { style: { gap: '4px' } },
              h('button.icon-btn', { title: 'Reconnect', onclick: () => post(`/api/machines/${def.id}/reconnect`) }, icon('refresh')),
              h('button.icon-btn', { title: 'Edit', onclick: () => this.machineDialog(def) }, icon('edit')),
              h('button.icon-btn', { title: 'Remove', onclick: () => this.removeMachine(def) }, icon('trash')),
            ),
      );
    };
    return [
      h('p.muted', { style: { marginTop: 0 } }, 'Vicar connects to herdr on each machine and shows every agent session running there. Connection details are stored encrypted with your password.'),
      local ? card({ id: 'local', label: local.label, kind: 'local' }, local) : null,
      state.machines.map((def) => card(def, live.get(def.id))),
      h('div.row', { style: { marginTop: '16px' } }, h('button.btn.primary', { onclick: () => this.machineDialog() }, icon('plus'), 'Add machine')),
    ];
  }

  async trust(id, fingerprint) {
    try {
      await post(`/api/machines/${id}/trust`, { fingerprint });
      await this.refreshMachines();
      toast('Trusted. Connecting…');
    } catch (err) {
      toast(err.message, { level: 'warn' });
    }
  }

  async removeMachine(def) {
    if (!confirm(`Remove ${def.label}? Its sessions disappear from Vicar; nothing changes on the machine.`)) return;
    await del(`/api/machines/${def.id}`);
    await this.refreshMachines();
  }

  machineDialog(existing = null) {
    const m = existing ?? { kind: 'ssh', port: 22, auth: { type: state.boot?.hasSshAgent ? 'agent' : 'vicar-key' }, enabled: true };
    const f = {
      label: h('input.input', { value: m.label ?? '', placeholder: 'e.g. build server', maxLength: 40, required: true }),
      host: h('input.input', { value: m.host ?? '', placeholder: 'host name or IP' }),
      port: h('input.input', { value: m.port ?? 22, type: 'number', min: 1, max: 65535 }),
      username: h('input.input', { value: m.username ?? '', placeholder: 'user', autocomplete: 'off' }),
      target: h('input.input', { value: m.target ?? '', placeholder: 'user@host or a Host from ~/.ssh/config' }),
      session: h('input.input', { value: m.session ?? '', placeholder: 'default' }),
      socketPath: h('input.input', { value: m.socketPath ?? '', placeholder: 'found automatically' }),
      privateKey: h('textarea.input.mono', { rows: 5, placeholder: existing?.auth?.hasPrivateKey ? 'Stored. Paste a new key to replace it.' : '-----BEGIN OPENSSH PRIVATE KEY-----', style: { fontSize: '12px' } }),
      passphrase: h('input.input', { type: 'password', placeholder: existing?.auth?.hasPassphrase ? 'Stored. Type to replace.' : 'only if the key has one', autocomplete: 'new-password' }),
      password: h('input.input', { type: 'password', placeholder: existing?.auth?.hasPassword ? 'Stored. Type to replace.' : '', autocomplete: 'new-password' }),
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
            'Generate key',
          ),
        );
      }
      const line = `echo '${state.vicarKey}' >> ~/.ssh/authorized_keys`;
      return h(
        'div',
        { style: { marginTop: '8px' }, onclick: (ev) => ev.stopPropagation() },
        h('div.d', 'Run this once on the remote machine as that user:'),
        h('code.pubkey.mono', line),
        h('button.btn.small', { type: 'button', style: { marginTop: '6px' }, onclick: () => navigator.clipboard?.writeText(line).then(() => toast('Copied.', { timeout: 1500 })) }, 'Copy'),
      );
    };

    const draw = () => {
      clear(
        kindSeg,
        [
          ['ssh', 'SSH'],
          ['openssh', 'System ssh'],
          ['local', 'This server'],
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
          h('div.grid2', h('div.field', h('label', 'Host'), f.host), h('div.field', h('label', 'User'), f.username)),
          h('div.field', { style: { maxWidth: '140px' } }, h('label', 'Port'), f.port),
          h('div.label', { style: { marginBottom: '8px' } }, 'Sign in with'),
          h(
            'div.choice-list',
            choice('vicar-key', 'A Vicar key (recommended)', 'Vicar makes its own key pair. You add the public key to the server once.', vicarKeyBox()),
            state.boot?.hasSshAgent ? choice('agent', 'My SSH agent', 'Uses the keys loaded in the SSH agent of the user running Vicar.') : null,
            choice('key', 'A private key', 'Paste a key. It is stored encrypted, never in plain text.', h('div', { style: { marginTop: '8px' }, onclick: (e) => e.stopPropagation() }, f.privateKey, h('div', { style: { marginTop: '8px' } }, f.passphrase))),
            choice('password', 'A password', 'Works, but keys are safer.', h('div', { style: { marginTop: '8px' }, onclick: (e) => e.stopPropagation() }, f.password)),
          ),
        ];
      } else if (kind === 'openssh') {
        fields = [
          h('div.callout', 'Uses the ssh command and ~/.ssh/config of the user running Vicar, like ', h('code', 'herdr --remote'), '. Keys and host checks are handled by OpenSSH.'),
          h('div.field', h('label', 'SSH target'), f.target),
          h('div.field', { style: { maxWidth: '140px' } }, h('label', 'Port (optional)'), f.port),
          h('button.btn.small', { type: 'button', onclick: () => importHerdr() }, 'Pick from herdr machines'),
        ];
      } else {
        fields = [h('div.callout', 'Another herdr instance on this server, for example a named session.'), h('div.field', h('label', 'Socket path (optional)'), f.socketPath)];
      }
      clear(
        body,
        h('div.field', h('label', 'Name'), f.label),
        h('div.field', h('label', 'How to connect'), kindSeg),
        fields,
        h('div.field', { style: { maxWidth: '260px', marginTop: '12px' } }, h('label', 'herdr session (optional)'), f.session, h('span.hint', 'Leave empty for the default session.')),
      );
    };

    const importHerdr = async () => {
      const list = await get('/api/herdr/saved-machines');
      if (!list.length) return toast('herdr has no saved machines on this server.');
      const pick = list[0];
      f.target.value = pick.target;
      if (!f.label.value) f.label.value = pick.label;
      if (pick.session) f.session.value = pick.session;
      toast(list.length > 1 ? `Filled in ${pick.label}. ${list.length - 1} more are saved in herdr.` : `Filled in ${pick.label}.`);
    };

    const test = async () => {
      clear(result, h('div.callout', 'Connecting…'));
      try {
        const r = await post('/api/machines/test', collect());
        if (r.ok) {
          clear(result, h('div.callout', h('strong', 'Connected. '), `herdr ${r.version ?? ''} with ${r.agents} agent session${r.agents === 1 ? '' : 's'}.`));
          if (r.hostKey) trustFingerprint = r.hostKey;
        } else if (r.code === 'HOSTKEY_UNTRUSTED' && r.fingerprint) {
          clear(
            result,
            h(
              'div.callout.warn',
              h('strong', 'Is this the right server? '),
              'It identifies itself with ',
              h('code', r.fingerprint),
              '. Compare with ',
              h('code', 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'),
              ' on the server.',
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
                  'Trust and test again',
                ),
              ),
            ),
          );
        } else {
          clear(result, h('div.callout.bad', r.code === 'HOSTKEY_MISMATCH' ? h('strong', 'Host key changed! ') : null, r.error));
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
              toast(`${f.label.value} saved. Connecting…`);
            } catch (err) {
              clear(result, h('div.callout.bad', err.message));
            }
          },
        },
        h('h4', existing ? `Edit ${existing.label}` : 'Add a machine'),
        body,
        result,
        h('div.row', { style: { marginTop: '8px' } }, h('button.btn', { type: 'button', onclick: test }, 'Test connection'), h('span.grow'), h('button.btn', { type: 'button', onclick: close }, 'Cancel'), h('button.btn.primary', { type: 'submit' }, 'Save')),
      ),
    );
    draw();
    document.body.append(backdrop);
    f.label.focus();
  }

  // ------------------------------------------------------------ orchestrator
  render_orchestrator() {
    const o = state.settings.orchestrator;
    const presets = state.boot.presets;
    const save = (patch) => saveSettings({ orchestrator: patch }).catch((err) => toast(err.message, { level: 'warn' }));
    const input = (value, onchange, props = {}) => h('input.input', { value: value ?? '', onchange: (ev) => onchange(ev.target.value), ...props });
    const select = (value, options, onchange) =>
      h('select.input', { onchange: (ev) => onchange(ev.target.value) }, options.map(([v, label]) => h('option', { value: v, selected: v === value }, label)));

    const hostId = o.host || 'local';
    const info = this.agentInfo?.hostId === hostId ? this.agentInfo : null;
    if (!info && !this.agentLoading) this.loadAgents(hostId);
    const hosts = info?.hosts ?? this.agentInfo?.hosts ?? [{ id: 'local', label: 'this machine', local: true }];
    const hostLabel = hosts.find((x) => x.id === hostId)?.label ?? hostId;
    const agents = info?.agents ?? [];
    const brain = o.brain || 'auto';
    const current = brain === 'claude-code' ? 'claude' : brain === 'acp' ? (o.acp.preset === 'claude-acp' ? 'claude' : o.acp.preset) : brain;
    const firstUsable = agents.find((a) => a.usable);
    const apiMode = brain === 'anthropic' || brain === 'openai';

    const status = (a) => {
      if (!a.installed) return h('span.badge', 'not installed');
      if (a.note) return h('span.badge.warn', a.note);
      if (a.signedIn) return h('span.badge.ok', 'signed in');
      return h('span.badge.ok', 'installed');
    };
    const pick = (a) => {
      if (a.brain === 'claude-code') save({ brain: 'claude-code' });
      else save({ brain: 'acp', acp: { preset: a.preset, command: presets.acp[a.preset]?.command ?? '' } });
    };
    const choice = (on, disabled, onclick, title, desc, badge) =>
      h(
        'button.choice' + (on ? '.on' : '') + (disabled ? '.disabled' : ''),
        { type: 'button', disabled: disabled && !on, onclick },
        h('input', { type: 'radio', checked: on, tabindex: -1, 'aria-hidden': 'true' }),
        h('div.grow', h('div.t', title, badge ? h('span', { style: { marginLeft: '8px' } }, badge) : null), desc ? h('div.d', desc) : null),
      );

    const autoDesc = !info
      ? 'Checking which agents are installed…'
      : firstUsable
        ? `Uses ${firstUsable.label} on ${hostLabel}, with the account it is signed in to.`
        : `No signed-in agent on ${hostLabel} yet.`;

    let details = null;
    if (brain === 'claude-code') {
      details = h(
        'div.grid2',
        h('div.field', h('label', 'Model (optional)'), input(o.claudeCode.model, (v) => save({ claudeCode: { model: v } }), { placeholder: 'default, or sonnet / haiku / opus' })),
        h('div.field', h('label', 'Command'), input(o.claudeCode.command, (v) => save({ claudeCode: { command: v } }))),
      );
    } else if (brain === 'acp') {
      details = h('div.field', h('label', 'Command'), input(o.acp.command, (v) => save({ acp: { command: v } })), h('span.hint', 'Vicar only approves its own tools for this agent; it denies everything else it asks for.'));
    } else if (brain === 'anthropic') {
      details = [
        this.secretField('anthropicApiKey', 'Anthropic API key', 'Optional if you signed in with `ant auth login` where Vicar runs. Stored encrypted.'),
        h(
          'div.grid2',
          h('div.field', h('label', 'Model'), select(o.anthropic.model, [['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5'], ['claude-haiku-5-5', 'Claude Haiku 5.5'], ['claude-fable-5-2', 'Claude Fable 5.2']], (v) => save({ anthropic: { model: v } }))),
          h('div.field', h('label', 'Effort'), select(o.anthropic.effort, [['low', 'Low (fast, fewest tokens)'], ['medium', 'Medium'], ['high', 'High']], (v) => save({ anthropic: { effort: v } }))),
        ),
      ];
    } else if (brain === 'openai') {
      const p = presets.openai[o.openai.preset] ?? presets.openai.custom;
      details = [
        h('div.field', h('label', 'Provider'), select(o.openai.preset, Object.entries(presets.openai).map(([k, v]) => [k, v.label]), (v) => save({ openai: { preset: v, baseUrl: presets.openai[v].baseUrl, model: presets.openai[v].model } }))),
        o.openai.preset === 'custom' ? h('div.field', h('label', 'Base URL'), input(o.openai.baseUrl, (v) => save({ openai: { baseUrl: v } }), { placeholder: 'https://…/v1' })) : null,
        h('div.field', h('label', 'Model'), input(o.openai.model, (v) => save({ openai: { model: v } }))),
        p.needsKey !== false || o.openai.preset === 'custom' ? this.secretField(`openaiApiKey:${o.openai.preset}`, `${p.label} API key`, 'Stored encrypted.') : null,
      ];
    }

    return [
      h(
        'div.section',
        h('h2', 'Who thinks'),
        h('p', 'The orchestrator is one of the coding agents you already use, signed in with your own account. It needs no API key, and it can only use Vicar\'s tools: it cannot edit files or run commands itself.'),
      ),
      h(
        'div.grid2',
        h(
          'div.field',
          h('label', 'Runs on'),
          select(
            hostId,
            hosts.map((x) => [x.id, x.local ? `${x.label} (where Vicar runs)` : `${x.label}${x.online === false ? ' (offline)' : ''}`]),
            (v) => {
              this.agentInfo = null;
              save({ host: v });
            },
          ),
          h('span.hint', 'Pick a server to use the agents installed and signed in there (over Vicar\'s SSH connection).'),
        ),
        h(
          'div.field',
          h('label', '\u00a0'),
          h('button.btn', { type: 'button', onclick: () => this.loadAgents(hostId, true) }, icon('refresh'), this.agentLoading ? 'Checking…' : 'Check again'),
        ),
      ),
      info?.error ? h('div.callout.bad', info.error) : null,
      h(
        'div.choice-list',
        choice(brain === 'auto', false, () => save({ brain: 'auto' }), 'Automatic', autoDesc, h('span.badge.accent', 'recommended')),
        agents.map((a) => choice(!apiMode && current === a.id, !a.installed, () => pick(a), a.label, null, status(a))),
      ),
      state.orchestrator?.brainError && brain === 'auto' ? h('div.callout.warn', state.orchestrator.brainError) : null,
      details && !apiMode ? details : null,
      h(
        'details.more',
        { open: apiMode },
        h('summary', 'Use an API key instead (optional)'),
        h(
          'div.choice-list',
          choice(brain === 'anthropic', false, () => save({ brain: 'anthropic' }), 'Claude API', 'Anthropic API key or `ant auth login`. Billed per token.'),
          choice(brain === 'openai', false, () => save({ brain: 'openai' }), 'OpenAI-compatible API', 'OpenAI, OpenRouter, Gemini, Groq, or a local model with Ollama.'),
        ),
        apiMode ? details : null,
      ),
      h('div.section', { style: { marginTop: '24px' } }),
      h(
        'div.grid2',
        h('div.field', h('label', 'Reply language'), input(o.language, (v) => save({ language: v }), { placeholder: 'English' }), h('span.hint', 'Pick a voice that speaks it, too.')),
        h('div.field', h('label', 'Fresh start after'), select(String(o.historyTurns), [['12', '12 turns (cheapest)'], ['24', '24 turns'], ['48', '48 turns']], (v) => save({ historyTurns: Number(v) })), h('span.hint', 'Then Vicar continues with a short recap, which keeps token use low.')),
      ),
      h('label.switch', h('input', { type: 'checkbox', checked: o.confirmDangerous, onchange: (ev) => save({ confirmDangerous: ev.target.checked }) }), 'Ask before risky actions (closing sessions, answering prompts, running commands)'),
      h('div.field', { style: { maxWidth: '360px' } }, h('label', 'Model for memory reflection'), input(state.settings.memory.reflectionModel, (v) => saveSettings({ memory: { reflectionModel: v } }), { placeholder: 'automatic (a small, cheap model)' })),
    ];
  }

  async loadAgents(hostId, refresh = false) {
    this.agentLoading = true;
    if (refresh) this.renderSoon();
    try {
      const res = await get(`/api/orchestrator/agents?host=${encodeURIComponent(hostId)}${refresh ? '&refresh=1' : ''}`);
      this.agentInfo = { hostId, ...res };
    } catch (err) {
      this.agentInfo = { hostId, hosts: this.agentInfo?.hosts, agents: [], error: err.message };
    } finally {
      this.agentLoading = false;
      if (this.section === 'orchestrator') this.renderSoon();
    }
  }

  secretField(name, label, hint) {
    const has = state.secrets.includes(name);
    const inputEl = h('input.input', { type: 'password', placeholder: has ? 'Saved. Paste a new one to replace it.' : 'Paste key', autocomplete: 'off' });
    return h(
      'div.field',
      h('label', label, has ? h('span.badge.ok', { style: { marginLeft: '8px' } }, 'saved') : null),
      h(
        'div.row',
        h('div.grow', inputEl),
        h(
          'button.btn',
          {
            type: 'button',
            onclick: async () => {
              if (!inputEl.value.trim()) return;
              const res = await put(`/api/secrets/${encodeURIComponent(name)}`, { value: inputEl.value });
              inputEl.value = '';
              set('secrets', res.secrets);
              toast('Saved encrypted.', { timeout: 2000 });
            },
          },
          'Save',
        ),
        has
          ? h(
              'button.btn.ghost',
              {
                type: 'button',
                onclick: async () => {
                  const res = await del(`/api/secrets/${encodeURIComponent(name)}`);
                  set('secrets', res.secrets);
                },
              },
              'Remove',
            )
          : null,
      ),
      h('span.hint', hint),
    );
  }

  // ------------------------------------------------------------ voice
  render_voice() {
    const v = state.settings.voice;
    const st = state.voice ?? { stt: {}, tts: {} };
    const save = (patch) => saveSettings({ voice: patch });
    const langNames = { en: 'English', de: 'German', fr: 'French', es: 'Spanish', it: 'Italian', nl: 'Dutch', pt: 'Portuguese', sv: 'Swedish', tr: 'Turkish', he: 'Hebrew' };
    const sttInstalled = st.stt.installedLanguages ?? [];
    const ttsState = st.tts.error ? h('span.badge.bad', 'unavailable') : st.tts.ready ? h('span.badge.ok', 'ready') : st.tts.loading ? h('span.badge.warn', 'loading…') : null;
    const host = st.stt.host ? `on ${st.stt.host}` : 'on this machine';
    return [
      h(
        'div.section',
        h('h2', 'Listening ', this.sttBadge(st.stt, v.stt)),
        h('p', `Kroko turns your speech into text ${host}, the machine Vicar runs on, in real time. Your audio never leaves it.`),
      ),
      h(
        'div.grid2',
        h(
          'div.field',
          h('label', 'Recognizer'),
          h(
            'select.input',
            { onchange: (ev) => save({ stt: { engine: ev.target.value } }) },
            h('option', { value: 'kroko', selected: v.stt.engine === 'kroko' }, `Kroko (${host})`),
            h('option', { value: 'browser', selected: v.stt.engine === 'browser' }, 'Browser speech recognition'),
          ),
        ),
        h(
          'div.field',
          h('label', 'Language you speak'),
          h(
            'select.input',
            { onchange: (ev) => save({ stt: { language: ev.target.value } }) },
            Object.entries(langNames).map(([k, n]) =>
              h('option', { value: k, selected: v.stt.language === k }, n + (v.stt.engine === 'kroko' && !v.stt.krokoUrl && !sttInstalled.includes(k) ? ' (download needed)' : '')),
            ),
          ),
        ),
      ),
      v.stt.engine === 'kroko' && !v.stt.krokoUrl ? this.sttModelPanel(st.stt, v.stt.language, langNames) : null,
      st.stt.error && v.stt.engine === 'kroko' && st.stt.available !== false ? h('div.callout.bad', st.stt.error) : null,
      h(
        'details.more',
        { open: Boolean(v.stt.krokoUrl) },
        h('summary', 'Use an external Kroko server instead'),
        h(
          'div.field',
          h('label', 'Kroko WebSocket URL'),
          h('input.input', { value: v.stt.krokoUrl, placeholder: 'ws://host:6006', onchange: (ev) => save({ stt: { krokoUrl: ev.target.value.trim() } }) }),
          h('span.hint', 'Leave empty to run Kroko inside Vicar.'),
        ),
      ),

      h('div.section', { style: { marginTop: '24px' } }, h('h2', 'Speaking ', ttsState), h('p', `Kokoro is a small open voice model (Apache 2.0) that speaks ${host}.`)),
      h(
        'div.grid2',
        h(
          'div.field',
          h('label', 'Voice engine'),
          h(
            'select.input',
            { onchange: (ev) => save({ tts: { engine: ev.target.value } }) },
            h('option', { value: 'kokoro', selected: v.tts.engine === 'kokoro' }, `Kokoro (natural, ${host})`),
            h('option', { value: 'browser', selected: v.tts.engine === 'browser' }, "Browser's built-in voice"),
            h('option', { value: 'off', selected: v.tts.engine === 'off' }, 'Off (text only)'),
          ),
        ),
        h('div.field', h('label', 'Voice'), h('select.input', { onchange: (ev) => save({ tts: { voice: ev.target.value } }) }, (st.tts.voices ?? []).map((x) => h('option', { value: x.id, selected: v.tts.voice === x.id }, x.label)))),
      ),
      h(
        'div.grid2',
        h('div.field', h('label', `Speed ${Number(v.tts.speed).toFixed(2)}×`), h('input', { type: 'range', min: 0.8, max: 1.4, step: 0.05, value: v.tts.speed, onchange: (ev) => save({ tts: { speed: Number(ev.target.value) } }) })),
        h(
          'div.field',
          h('label', 'Model precision'),
          h(
            'select.input',
            { onchange: (ev) => save({ tts: { dtype: ev.target.value } }) },
            h('option', { value: 'fp32', selected: v.tts.dtype === 'fp32' }, 'Full (fastest on most CPUs, ~900 MB RAM)'),
            h('option', { value: 'q8', selected: v.tts.dtype === 'q8' }, 'Compact (~500 MB RAM, slower)'),
          ),
        ),
      ),
      st.tts.error ? h('div.callout.bad', st.tts.error) : null,
      h('button.btn', { type: 'button', onclick: () => post('/api/voice/test') }, icon('speaker'), 'Play a sample'),
      h('p.faint', { style: { fontSize: '13px', marginTop: '16px' } }, 'Kokoro voices: Apache 2.0. Kroko community models: CC BY-SA 4.0, by Banafo.'),
    ];
  }

  sttBadge(stt, cfg) {
    if (cfg.engine !== 'kroko') return null;
    if (cfg.krokoUrl) return h('span.badge', 'external');
    if (stt.available === false) return h('span.badge.bad', 'unavailable');
    if (stt.install) return h('span.badge.warn', 'downloading…');
    if (!stt.installed) return h('span.badge.warn', 'not downloaded');
    if (stt.loading) return h('span.badge.warn', 'loading…');
    if (stt.running) return h('span.badge.ok', 'ready');
    return h('span.badge', 'idle');
  }

  sttModelPanel(stt, lang, langNames) {
    if (stt.available === false) return h('div.callout.bad', stt.error ?? 'The speech engine is not available on this machine.');
    const mb = Math.round((stt.modelSize ?? 156e6) / 1e6);
    const installing = stt.install;
    const panel = h('div.model-panel');
    if (installing) {
      panel.append(this.progressBar(installing, langNames));
    } else if (!stt.installed) {
      panel.append(
        h(
          'div.callout.warn',
          h('div', `The ${langNames[lang] ?? lang} speech model is not on this machine yet (${mb} MB, downloaded once from Hugging Face). Until then, Vicar uses the browser's recognizer where available.`),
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
                  toast(err.message, { level: 'bad' });
                }
              },
            },
            icon('download'),
            `Download ${langNames[lang] ?? lang} model`,
          ),
        ),
      );
    }
    const others = (stt.installedLanguages ?? []).filter((l) => l !== lang);
    if (stt.installedLanguages?.length) {
      panel.append(
        h(
          'div.model-list',
          h('span.faint', 'Downloaded: '),
          stt.installedLanguages.map((l) =>
            h(
              'span.chip',
              langNames[l] ?? l,
              others.includes(l)
                ? h(
                    'button.chip-x',
                    {
                      type: 'button',
                      title: `Delete the ${langNames[l] ?? l} model`,
                      'aria-label': `Delete the ${langNames[l] ?? l} model`,
                      onclick: async () => {
                        try {
                          const res = await del(`/api/voice/stt/models/${l}`);
                          set('voice', res.voice);
                        } catch (err) {
                          toast(err.message, { level: 'bad' });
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
          ? `Downloading the ${langNames[q.lang] ?? q.lang} model… ${Math.round(q.done / 1e6)} of ${Math.round(q.total / 1e6)} MB`
          : `Unpacking the ${langNames[q.lang] ?? q.lang} model…`;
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
      h('label.switch', h('input', { type: 'checkbox', checked: n.announceBlocked, onchange: (ev) => save({ announceBlocked: ev.target.checked }) }), 'Tell me when an agent needs my input'),
      h('label.switch', h('input', { type: 'checkbox', checked: n.announceDone, onchange: (ev) => save({ announceDone: ev.target.checked }) }), 'Tell me when an agent finishes'),
      h('div.field', { style: { marginTop: '16px' } }, h('label', 'Spoken summaries'),
        h(
          'div.choice-list',
          [
            ['tasks', 'For tasks I gave through Vicar', 'Vicar reads the result and tells you what came out. Recommended.'],
            ['all', 'For every agent', 'Uses more tokens: one short orchestrator turn per finished agent.'],
            ['off', 'Never', 'Only a short notice, no model involved.'],
          ].map(([id, t, d]) =>
            h('button.choice' + (n.summarize === id ? '.on' : ''), { type: 'button', onclick: () => save({ summarize: id }) }, h('input', { type: 'radio', checked: n.summarize === id, tabindex: -1, 'aria-hidden': 'true' }), h('div', h('div.t', t), h('div.d', d))),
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
            h('div.name', name, h('div.faint', { style: { fontWeight: 400, fontSize: '12px' } }, desc)),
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
        'Your password never leaves this server and is not stored. It derives the key (scrypt) that encrypts the vault with AES-256-GCM: SSH keys, passwords, host keys and API keys. After a restart, Vicar stays locked until you sign in.',
      ),
      h(
        'form',
        {
          style: { maxWidth: '380px' },
          onsubmit: async (ev) => {
            ev.preventDefault();
            try {
              await post('/api/password', { current: cur.value, next: next.value });
              clear(msg, h('div.callout', 'Password changed. Other devices were signed out.'));
              cur.value = next.value = '';
            } catch (err) {
              clear(msg, h('div.callout.bad', err.message));
            }
          },
        },
        h('div.field', h('label', 'Current password'), cur),
        h('div.field', h('label', 'New password'), next, h('span.hint', 'At least 10 characters.')),
        msg,
        h('button.btn.primary', { type: 'submit' }, 'Change password'),
      ),
    ];
  }
}
