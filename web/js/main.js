import { h, clear, icon, debounce } from './dom.js';
import { get, post, put, Socket } from './api.js';
import { state, set, emit, on, glyph, sessionTitle, STATUS_LABEL, agentName, brainLabel, findSession } from './store.js';
import { Voice } from './voice.js';
import { toast } from './toast.js';
import { OrchestratorView } from './views/orchestrator.js';
import { SessionView } from './views/session.js';
import { MemoryView } from './views/memory.js';
import { openSettings } from './views/settings.js';

const root = document.getElementById('root');
let socket = null;
let voice = null;
let currentView = null;

export function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('vicar-theme', theme);
}

export function navigate(hash) {
  if (location.hash !== hash) location.hash = hash;
  else route();
}

// ---------------------------------------------------------------- auth screens

function authScreen({ title, text, fields, submit, onSubmit, footer }) {
  const error = h('div.error', { role: 'alert' });
  const button = h('button.btn.primary', { type: 'submit', style: { width: '100%', justifyContent: 'center', height: '40px' } }, submit);
  const form = h(
    'form.auth-card',
    {
      onsubmit: async (ev) => {
        ev.preventDefault();
        error.textContent = '';
        button.disabled = true;
        try {
          await onSubmit(Object.fromEntries(new FormData(form)));
        } catch (err) {
          error.textContent = err.message;
        } finally {
          button.disabled = false;
        }
      },
    },
    h('h1.wordmark', 'Vicar'),
    h('p', title ? h('strong', title, h('br')) : null, text),
    fields,
    error,
    button,
    footer,
  );
  clear(root, h('div.auth', form));
  form.querySelector('input')?.focus();
}

function showSetup() {
  authScreen({
    title: 'Set your Vicar password.',
    text: 'It signs you in and encrypts everything secret Vicar stores: SSH keys, passwords and API keys. It cannot be recovered, so keep it somewhere safe.',
    fields: [
      h('div.field', h('label', { for: 'pw' }, 'Password'), h('input.input#pw', { name: 'password', type: 'password', autocomplete: 'new-password', minLength: 10, required: true }), h('span.hint', 'At least 10 characters. A short sentence works well.')),
      h('div.field', h('label', { for: 'pw2' }, 'Repeat password'), h('input.input#pw2', { name: 'repeat', type: 'password', autocomplete: 'new-password', required: true })),
    ],
    submit: 'Create password',
    onSubmit: async ({ password, repeat }) => {
      if (password !== repeat) throw new Error('The passwords do not match.');
      await post('/api/setup', { password });
      await enterApp();
    },
  });
}

function showLogin() {
  authScreen({
    text: 'Sign in to unlock your machines and keys.',
    fields: [h('div.field', h('label', { for: 'pw' }, 'Password'), h('input.input#pw', { name: 'password', type: 'password', autocomplete: 'current-password', required: true }))],
    submit: 'Sign in',
    onSubmit: async ({ password }) => {
      await post('/api/login', { password });
      await enterApp();
    },
    footer: h('p.faint', { style: { marginTop: '16px', fontSize: '13px' } }, 'Forgot it? Run "vicar reset-password" on the server. Saved machines and keys are lost then.'),
  });
}

// ---------------------------------------------------------------- app shell

async function enterApp() {
  const boot = await get('/api/bootstrap');
  state.boot = boot;
  state.settings = boot.settings;
  state.fleet = boot.fleet;
  state.machines = boot.machines;
  state.transcript = boot.transcript;
  state.tasks = boot.tasks;
  state.questions = boot.questions ?? [];
  state.orchestrator = boot.orchestrator;
  state.voice = boot.voice;
  state.vicarKey = boot.vicarKey;
  applyTheme(boot.settings.ui?.theme ?? 'vestry');

  socket = new Socket({
    onMessage: handleMessage,
    onAudio: (buf) => voice.speaker.playFrame(buf),
    onStatus: (s) => {
      set('socket', s);
      if (s === 'open') {
        socket.send({ type: 'audio', enabled: voice.speaker.enabled });
        if (state.view.kind === 'session') emit('rewatch');
        // Catch up on anything missed while disconnected.
        if (state.wasClosed) refresh();
      } else state.wasClosed = true;
    },
  });
  voice = new Voice(socket);
  socket.connect();

  buildShell();
  window.addEventListener('hashchange', route);
  route();
  installShortcuts();
  // The first gesture anywhere unlocks audio playback.
  window.addEventListener('pointerdown', () => voice.speaker.ensure(), { once: true });
}

async function refresh() {
  try {
    const boot = await get('/api/bootstrap');
    set('fleet', boot.fleet);
    set('tasks', boot.tasks);
    set('questions', boot.questions ?? []);
    set('orchestrator', boot.orchestrator);
    state.transcript = boot.transcript;
    emit('transcript', { op: 'reset' });
  } catch (err) {
    if (err.status === 401) location.reload();
  }
}

function handleMessage(msg) {
  switch (msg.type) {
    case 'fleet':
      set('fleet', { tree: msg.tree, summary: msg.summary });
      break;
    case 'transcript.add':
      state.transcript.push(msg.data);
      if (state.transcript.length > 300) state.transcript.splice(0, 100);
      emit('transcript', { op: 'add', entry: msg.data });
      break;
    case 'transcript.delta': {
      const e = state.transcript.find((x) => x.id === msg.data.id);
      if (e) e.text = (e.text ?? '') + msg.data.delta;
      emit('transcript', { op: 'delta', id: msg.data.id, entry: e });
      break;
    }
    case 'transcript.tool': {
      const e = state.transcript.find((x) => x.id === msg.data.id);
      if (e) {
        e.tools = e.tools ?? [];
        const i = e.tools.findIndex((t) => t.id === msg.data.tool.id);
        if (i >= 0) e.tools[i] = msg.data.tool;
        else e.tools.push(msg.data.tool);
      }
      emit('transcript', { op: 'tool', id: msg.data.id, entry: e });
      break;
    }
    case 'transcript.done': {
      const e = state.transcript.find((x) => x.id === msg.data.id);
      if (e) Object.assign(e, { state: msg.data.state, error: msg.data.error, text: msg.data.text });
      emit('transcript', { op: 'done', id: msg.data.id, entry: e });
      break;
    }
    case 'confirm.request':
      state.orchestrator.confirms = [...state.orchestrator.confirms.filter((c) => c.id !== msg.data.id), msg.data];
      emit('orchestrator');
      break;
    case 'confirm.done':
      state.orchestrator.confirms = state.orchestrator.confirms.filter((c) => c.id !== msg.data.id);
      emit('orchestrator');
      break;
    case 'orchestrator':
      set('orchestrator', msg.state);
      break;
    case 'tasks':
      set('tasks', msg.tasks);
      break;
    case 'questions':
      set('questions', msg.questions);
      break;
    case 'settings':
      set('settings', msg.settings);
      applyTheme(msg.settings.ui?.theme ?? 'vestry');
      break;
    case 'voice':
      set('voice', msg.voice);
      break;
    case 'voice.install':
      if (state.voice?.stt) state.voice.stt.install = msg.install;
      set('voiceInstall', msg.install);
      break;
    case 'notice':
      toast(msg.text, { level: msg.level });
      break;
    case 'agent-status':
      if (msg.to === 'blocked' && !(state.view.kind === 'session' && state.view.id === msg.session.id)) {
        toast(`${msg.session.name || agentName(msg.session.agent)} on ${msg.session.machine} needs your input.`, {
          level: 'warn',
          kicker: 'Blocked',
          action: { label: 'Open', run: () => navigate(`#/s/${encodeURIComponent(msg.session.id)}`) },
          timeout: 12000,
        });
      }
      break;
    case 'learned':
      if (msg.actor !== 'user') {
        toast(msg.item.text ?? '', {
          kicker: msg.item.status === 'proposed' ? 'Vicar suggests remembering' : msg.updated ? 'Vicar updated its memory' : 'Vicar learned',
          action: { label: 'Review', run: () => navigate('#/memory') },
          timeout: 8000,
        });
      }
      emit('memory');
      break;
    case 'memory.changed':
      emit('memory');
      break;
    case 'screen':
      emit('screen', msg);
      break;
    case 'stt.ready':
      voice.onReady();
      break;
    case 'stt.partial':
      voice.onPartial(msg.text);
      break;
    case 'stt.final':
      voice.onFinal(msg.text);
      break;
    case 'stt.error':
      voice.onError(msg.message);
      break;
    case 'speak':
      voice.speaker.speakText(msg.text, document.documentElement.lang);
      break;
    case 'tts.stop':
      voice.speaker.stop();
      break;
    default:
      break;
  }
}

let shell = null;

function buildShell() {
  const main = h('main.main');
  const filter = h('input.input', {
    type: 'search',
    placeholder: 'Filter sessions',
    'aria-label': 'Filter sessions',
    oninput: debounce(() => renderSessions(), 120),
  });
  const sessions = h('div.sessions', { role: 'list' });
  const orchItem = h('button.nav-item.primary', { onclick: () => navigate('#/') });
  const sessionCount = h('span.badge');
  const conn = h('span.dot', { title: 'Connection' });
  const sidebar = h(
    'aside.sidebar',
    h('div.side-head', h('h1.wordmark', 'Vicar'), conn),
    h('nav.nav', orchItem),
    h('div.side-section', h('span', 'Sessions'), sessionCount),
    h('div.side-filter', filter),
    sessions,
    h(
      'div.side-foot',
      h('button.btn.ghost.small', { onclick: () => navigate('#/memory') }, icon('brain'), 'Memory'),
      h('button.btn.ghost.small', { onclick: () => openSettings() }, icon('settings'), 'Settings'),
      h('span.grow'),
      h(
        'button.icon-btn',
        {
          title: 'Sign out',
          'aria-label': 'Sign out',
          onclick: async () => {
            await post('/api/logout');
            location.reload();
          },
        },
        icon('logout'),
      ),
    ),
  );
  const app = h('div.app', sidebar, main);
  clear(root, app);
  shell = { app, main, sessions, filter, orchItem, sessionCount, conn };

  // Close the drawer on mobile after picking something.
  sidebar.addEventListener('click', (ev) => {
    if (ev.target.closest('.nav-item, .session-row')) app.classList.remove('drawer');
  });

  on(['fleet', 'view'], renderSessions);
  on(['orchestrator', 'view', 'fleet', 'settings'], renderOrchItem);
  on('socket', (s) => {
    conn.className = 'dot ' + (s === 'open' ? 'online' : 'connecting');
    conn.title = s === 'open' ? 'Connected' : 'Reconnecting…';
  });
  renderSessions();
  renderOrchItem();
}

export function toggleDrawer() {
  shell?.app.classList.toggle('drawer');
}

function renderOrchItem() {
  const o = state.orchestrator;
  const blocked = state.fleet.summary?.blocked ?? 0;
  const own = o.brainSession ? findSession(o.brainSession) : null;
  const sub =
    own?.status === 'blocked'
      ? 'Needs you in its terminal'
      : o.busy
        ? 'Thinking…'
        : o.confirms?.length
          ? 'Waiting for your answer'
          : (brainLabel() ?? 'Talk or type to delegate');
  clear(
    shell.orchItem,
    icon('conductor'),
    h('span.grow', h('div.title', 'Orchestrator'), h('div.sub', sub)),
    blocked ? h('span.badge.bad.count', { title: `${blocked} blocked` }, String(blocked)) : null,
  );
  shell.orchItem.classList.toggle('active', state.view.kind === 'orchestrator');
}

function renderSessions() {
  const q = shell.filter.value.trim().toLowerCase();
  const out = [];
  let total = 0;
  for (const m of state.fleet.tree) {
    const rows = [];
    for (const w of m.workspaces ?? []) {
      const panes = w.panes.filter((p) => {
        if (p.orchestrator) return false; // that one is the Orchestrator item at the top
        if (!p.agent && !q) return false; // plain shells only show up when searching
        if (!q) return true;
        return [p.name, p.agent, w.label, m.label, p.cwd, p.title].some((v) => v && String(v).toLowerCase().includes(q));
      });
      if (!panes.length) continue;
      rows.push(h('div.ws-label', { title: w.label }, w.label));
      for (const p of panes) {
        if (p.agent) total++;
        const active = state.view.kind === 'session' && state.view.id === p.id;
        const where = p.cwd ? p.cwd.replace(/^\/(root|home\/[^/]+)/, '~') : '';
        rows.push(
          h(
            'button.session-row' + (active ? '.active' : ''),
            {
              role: 'listitem',
              title: `${agentName(p.agent)}${p.name ? ` "${p.name}"` : ''} · ${m.label} · ${w.label}${where ? ` · ${where}` : ''}`,
              onclick: () => navigate(`#/s/${encodeURIComponent(p.id)}`),
            },
            h('span.glyph', glyph(p.agent)),
            h('span', { style: { minWidth: 0 } }, h('div.name', sessionTitle(p)), h('div.meta', where || agentName(p.agent))),
            h('span.row', { style: { gap: '6px' } }, p.status === 'blocked' ? h('span.status-text.blocked', STATUS_LABEL.blocked) : null, h(`span.dot.${p.status}`, { title: p.status })),
          ),
        );
      }
    }
    const err = m.status !== 'online' ? (m.error ?? (m.status === 'connecting' ? 'Connecting…' : m.status)) : null;
    if (!rows.length && !err && q) continue;
    out.push(
      h(
        'div.machine-group',
        h('div.machine-label', h(`span.dot.${m.status}`), h('span', m.label), err ? h('span.err', { title: err }, err) : null),
        rows.length ? rows : !err ? h('div.empty-side', 'No agents running here.') : null,
      ),
    );
  }
  if (!state.fleet.tree.length) out.push(h('div.empty-side', 'No machines yet. Add one in Settings.'));
  clear(shell.sessions, out);
  shell.sessionCount.textContent = String(total);
}

// ---------------------------------------------------------------- routing

function route() {
  const hash = location.hash || '#/';
  let view;
  if (hash.startsWith('#/s/')) view = { kind: 'session', id: decodeURIComponent(hash.slice(4)) };
  else if (hash === '#/memory') view = { kind: 'memory' };
  else view = { kind: 'orchestrator' };
  currentView?.destroy?.();
  set('view', view);
  const ctx = { socket, voice, navigate, toggleDrawer, openSettings };
  if (view.kind === 'session') currentView = new SessionView(view.id, ctx);
  else if (view.kind === 'memory') currentView = new MemoryView(ctx);
  else currentView = new OrchestratorView(ctx);
  clear(shell.main, currentView.el);
  currentView.mounted?.();
}

function installShortcuts() {
  // Hold Space to talk when no text field has focus.
  let spaceDown = false;
  const typing = (el) => el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  window.addEventListener('keydown', (ev) => {
    if (ev.code === 'Space' && !ev.repeat && !typing(document.activeElement) && !document.querySelector('.modal-backdrop')) {
      if (state.view.kind !== 'orchestrator') return;
      ev.preventDefault();
      spaceDown = true;
      if (voice.phase === 'listening' && voice.continuous) voice.end();
      else voice.begin({ continuous: state.settings.voice.mode === 'handsfree' });
    } else if (ev.key === 'Escape') {
      if (voice.phase === 'listening') voice.cancel();
      else voice.hush();
    }
  });
  window.addEventListener('keyup', (ev) => {
    if (ev.code === 'Space' && spaceDown) {
      ev.preventDefault(); // don't also click a focused button
      spaceDown = false;
      if (state.settings.voice.mode !== 'handsfree') voice.end();
    }
  });
}

// ---------------------------------------------------------------- start

export async function saveSettings(patch) {
  const res = await put('/api/settings', patch);
  set('settings', res.settings);
  return res.settings;
}

async function start() {
  try {
    const st = await get('/api/status');
    if (!st.setup) return showSetup();
    if (!st.authenticated) return showLogin();
    await enterApp();
  } catch (err) {
    if (err.status === 401) return showLogin();
    clear(root, h('div.auth', h('div.auth-card', h('h1.wordmark', 'Vicar'), h('p', `Cannot reach the server: ${err.message}`), h('button.btn', { onclick: () => location.reload() }, 'Try again'))));
  }
}

start();
