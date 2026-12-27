import { ownZone } from './clock.js';
import { h, clear, icon, debounce } from './dom.js';
import { get, post, put, Socket } from './api.js';
import { state, set, emit, on, glyph, sessionTitle, STATUS_LABEL, shownStatus, agentName, allSessions, brainLabel, findSession, tildify, folderName, inApp } from './store.js';
import { Voice } from './voice.js';
import { toast } from './toast.js';
import { OrchestratorView } from './views/orchestrator.js';
import { SessionView } from './views/session.js';
import { OverviewView } from './views/overview.js';
import { HistoryView } from './views/history.js';
import { askChain } from './views/chain.js';
import { groupSessions, matches, nextNeeding, sessionFields } from './find.js';
import { notifyBrowser } from './browser-notify.js';
import { openSwitcher } from './switcher.js';
import { askNewSession } from './views/new-session.js';
import { askCloseSession } from './views/close-session.js';
import { renameButton } from './views/rename-session.js';
import { MemoryView } from './views/memory.js';
import { SouffleurView, souffleurStatus, toggleSouffleur } from './views/souffleur.js';
import { openUsage } from './views/usage.js';
import { openSettings } from './views/settings.js';
import { draftText, keepText, pruneDrafts } from './drafts.js';
import { getLanguage, setLanguage, tr } from './i18n.js';

const root = document.getElementById('root');
let socket = null;
let voice = null;
let currentView = null;

function useLanguage(code) {
  setLanguage(code);
  document.documentElement.lang = getLanguage();
}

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
    title: tr('Set your Vicar password.'),
    text: tr('It signs you in and encrypts everything secret Vicar stores: SSH keys and passwords. It cannot be recovered, so keep it somewhere safe.'),
    fields: [
      h('div.field', h('label', { for: 'code' }, tr('Setup code')), h('input.input#code', { name: 'code', autocomplete: 'one-time-code', autocapitalize: 'characters', spellcheck: false, placeholder: 'XXXX-XXXX', required: true }), h('span.hint', tr('Vicar shows it in its log when it starts. On the server, "vicar setup-code" prints it.'))),
      h('div.field', h('label', { for: 'pw' }, tr('Password')), h('input.input#pw', { name: 'password', type: 'password', autocomplete: 'new-password', minLength: 10, required: true }), h('span.hint', tr('At least 10 characters. A short sentence works well.'))),
      h('div.field', h('label', { for: 'pw2' }, tr('Repeat password')), h('input.input#pw2', { name: 'repeat', type: 'password', autocomplete: 'new-password', required: true })),
    ],
    submit: tr('Create password'),
    onSubmit: async ({ code, password, repeat }) => {
      if (password !== repeat) throw new Error(tr('The passwords do not match.'));
      await post('/api/setup', { password, code });
      await enterApp();
    },
  });
}

function showLogin() {
  authScreen({
    text: tr('Sign in to unlock your machines and keys.'),
    fields: [h('div.field', h('label', { for: 'pw' }, tr('Password')), h('input.input#pw', { name: 'password', type: 'password', autocomplete: 'current-password', required: true }))],
    submit: tr('Sign in'),
    onSubmit: async ({ password }) => {
      await post('/api/login', { password });
      await enterApp();
    },
    footer: [
      h('p.faint', { style: { marginTop: '16px', fontSize: '13px' } }, tr('Forgot it? Run "vicar reset-password" on the server. Saved machines and keys are lost then.')),
      // On an Android phone's browser: the app is one tap away, no sign-in needed.
      /android/i.test(navigator.userAgent) && !inApp ? appLink() : null,
    ],
  });
}

function appLink() {
  const p = h('p', { style: { marginTop: '12px', fontSize: '13px' } });
  get('/api/app')
    .then((info) => info.android && p.append(h('a', { href: '/api/app/android.apk', download: 'vicar.apk' }, tr('Get the Vicar app for Android'))))
    .catch(() => {});
  return p;
}

// ---------------------------------------------------------------- app shell

/** Take over everything the server knows: at start and after a reconnect. */
function applyBoot(boot) {
  // The page is built in one language; another one needs it built anew.
  if (shell && boot.settings.language !== getLanguage()) return location.reload();
  useLanguage(boot.settings.language);
  state.boot = boot;
  for (const key of ['settings', 'fleet', 'machines', 'unlocked', 'transcript', 'tasks', 'questions', 'later', 'schedules', 'plans', 'overlaps', 'usage', 'cache', 'orchestrator', 'souffleur', 'voice', 'vicarKey', 'devices']) set(key, boot[key]);
  applyTheme(boot.settings.ui?.theme ?? 'vestry');
}

const loadBoot = async () => applyBoot(await get(`/api/bootstrap?zone=${encodeURIComponent(ownZone())}`));

async function enterApp() {
  await loadBoot();

  socket = new Socket({
    onMessage: handleMessage,
    onAudio: (buf) => voice.speaker.playFrame(buf),
    onSignedOut: (unsent) => {
      // What did not get through is in the message box again after signing in.
      const said = unsent.map((m) => JSON.parse(m)).filter((m) => m.type === 'say').map((m) => m.text);
      if (said.length) keepText('orchestrator', [...said, draftText('orchestrator')].filter(Boolean).join('\n'));
      location.reload();
    },
    onStatus: (s) => {
      set('socket', s);
      if (s === 'open') {
        socket.send({ type: 'audio', enabled: voice.speaker.enabled });
        if (state.view.kind === 'session') emit('rewatch');
        // Catch up on anything missed while disconnected.
        if (state.wasClosed) refresh();
      } else {
        state.wasClosed = true;
        emit('unwatched');
      }
    },
  });
  voice = new Voice(socket);
  socket.connect();

  buildShell();
  if (state.unlocked === false) {
    // On a phone the sidebar is folded away; say so where it is seen.
    lockedToast = toast(tr('Vicar restarted: your SSH machines come back once you enter the Vicar password. This phone opens them by itself from then on.'), {
      kicker: tr('Machines locked'),
      level: 'warn',
      timeout: 0,
      action: { label: tr('Unlock'), run: () => (shell.app.classList.add('drawer'), shell.locked.querySelector('input')?.focus()) },
    });
  }
  if (state.boot.damaged?.length) {
    toast(tr('These files were damaged, so Vicar started without them. They are still in its data folder: {files}', { files: state.boot.damaged.map((d) => d.kept).join(', ') }), {
      level: 'warn',
      timeout: 0,
      action: { label: tr('Got it'), run: () => post('/api/damaged/seen').catch(() => {}) },
    });
  }
  const kept = state.later.filter((i) => i.held);
  if (kept.length) {
    toast(tr('Vicar restarted. Messages still waiting for your OK: {n}', { n: kept.length }), {
      level: 'warn',
      timeout: 0,
      action: { label: tr('Open'), run: () => navigate(`#/s/${encodeURIComponent(kept[0].sessionId)}`) },
    });
  }
  window.addEventListener('hashchange', route);
  route();
  installShortcuts();
  // The first gesture anywhere unlocks audio playback.
  window.addEventListener('pointerdown', () => voice.speaker.ensure(), { once: true });
}

async function refresh() {
  try {
    await loadBoot();
  } catch (err) {
    if (err.status === 401) location.reload();
  }
}

function handleMessage(msg) {
  switch (msg.type) {
    case 'fleet':
      set('fleet', { tree: msg.tree, summary: msg.summary });
      break;
    case 'vault':
      // Opened (or locked) elsewhere: the machines come with the rest.
      if (msg.unlocked !== state.unlocked) refresh();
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
      // Vicar reports on its own (an agent finished, asks, hit a limit):
      // seen wherever you are, not only in the conversation.
      if (msg.data.kind === 'event' && msg.data.state === 'done' && msg.data.text?.trim() && state.view.kind !== 'orchestrator') {
        toast(msg.data.text.trim(), { kicker: 'Vicar', action: { label: tr('Open'), run: () => navigate('#/') }, timeout: 15000 });
      }
      break;
    }
    case 'confirm.request':
      state.orchestrator.confirms = [...state.orchestrator.confirms.filter((c) => c.id !== msg.data.id), msg.data];
      notifyBrowser({ key: `c:${msg.data.id}`, title: tr('Vicar asks: {title}?', { title: msg.data.title }), body: msg.data.detail ?? '', urgent: true, open: () => navigate('#/') });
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
    case 'plans':
      set('plans', msg.plans);
      break;
    case 'overlaps':
      set('overlaps', msg.overlaps);
      break;
    case 'schedules':
      set('schedules', msg.schedules);
      break;
    case 'later':
      set('later', msg.later);
      break;
    case 'cache':
      set('cache', msg.cache);
      break;
    case 'usage':
      set('usage', msg.usage);
      break;
    case 'settings':
      if (msg.settings.language !== getLanguage()) return location.reload();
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
    case 'devices':
      set('devices', msg.devices);
      break;
    case 'voice.tts-install':
      if (state.voice?.tts?.german) state.voice.tts.german.install = msg.install;
      set('ttsInstall', msg.install);
      break;
    case 'notice':
      toast(msg.text, { level: msg.level });
      break;
    case 'agent-status':
      tellBrowser(msg);
      if (msg.to === 'blocked' && !(state.view.kind === 'session' && state.view.id === msg.session.id)) {
        toast(tr('{who} on {machine} needs your input.', { who: sessionTitle(msg.session), machine: msg.session.machine }), {
          level: 'warn',
          kicker: tr('Blocked'),
          action: { label: tr('Open'), run: () => navigate(`#/s/${encodeURIComponent(msg.session.id)}`) },
          timeout: 12000,
        });
      }
      break;
    case 'learned':
      if (msg.actor !== 'user') {
        toast(msg.item.text ?? '', {
          kicker: msg.item.status === 'proposed' ? tr('Vicar suggests remembering') : msg.updated ? tr('Vicar updated its memory') : tr('Vicar learned'),
          action: { label: tr('Review'), run: () => navigate('#/memory') },
          timeout: 8000,
        });
      }
      emit('memory');
      break;
    case 'souffleur':
      set('souffleur', msg.state);
      break;
    case 'souffleur.changed':
      emit('souffleurChanged', msg.what);
      break;
    case 'memory.changed':
      emit('memory');
      break;
    case 'screen':
      emit('screen', msg);
      break;
    case 'term.data':
    case 'term.closed':
      emit('term', msg);
      break;
    case 'stt.ready':
      voice.onReady();
      break;
    case 'stt.partial':
      voice.onPartial(msg.text);
      break;
    case 'stt.final':
      voice.onFinal(msg.text, msg.draft);
      break;
    case 'stt.error':
      voice.onError(msg.message);
      break;
    case 'speak':
      voice.speaker.speakText(msg.text, msg.lang || document.documentElement.lang);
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
    placeholder: tr('Filter sessions'),
    'aria-label': tr('Filter sessions'),
    oninput: debounce(() => renderSessions(), 120),
  });
  const sessions = h('div.sessions', { role: 'list' });
  const overItem = h('button.nav-item', { onclick: () => navigate('#/overview') });
  const orchItem = h('button.nav-item', { onclick: () => navigate('#/') });
  const memItem = h('button.nav-item', { onclick: () => navigate('#/memory') }, icon('brain'), h('span.title.grow', tr('Memory')));
  const histItem = h('button.nav-item', { onclick: () => navigate('#/history') }, icon('clock'), h('span.title.grow', tr('History')));
  const soufItem = h('div.souf-item');
  const sessionCount = h('span.row', { style: { gap: '6px' } });
  const conn = h('span.dot', { title: tr('Connection') });
  const locked = h('form.side-locked', { hidden: true, onsubmit: unlockVault });
  const sidebar = h(
    'aside.sidebar',
    h('div.side-head', h('h1.wordmark', 'Vicar'), conn),
    h('nav.nav', overItem, orchItem, soufItem, memItem, histItem),
    locked,
    h('div.side-section', h('span.grow', tr('Sessions')), sessionCount, h('button.icon-btn.side-new', { type: 'button', title: tr('New session'), 'aria-label': tr('New session'), onclick: () => askNewSession({ navigate }) }, icon('plus'))),
    h('div.side-filter', filter, h('button.icon-btn', { type: 'button', title: `${tr('Go to')} (Ctrl+F)`, 'aria-label': tr('Go to'), onclick: quickSwitch }, icon('search'))),
    sessions,
    h(
      'div.side-foot',
      h('button.btn.ghost.small', { onclick: () => openSettings() }, icon('settings'), tr('Settings')),
      h('span.grow'),
      inApp
        ? h('a.icon-btn', { href: 'vicar-app://settings', title: tr('App settings'), 'aria-label': tr('App settings') }, icon('phone'))
        : h(
            'button.icon-btn',
            {
              title: tr('Sign out'),
              'aria-label': tr('Sign out'),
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
  shell = { app, main, sessions, filter, overItem, orchItem, soufItem, memItem, histItem, sessionCount, conn, locked };

  // Close the drawer on mobile after picking something.
  sidebar.addEventListener('click', (ev) => {
    if (ev.target.closest('.nav-item, .session-row')) app.classList.remove('drawer');
  });

  on(['fleet', 'view'], renderSessions);
  on('fleet', () => pruneDrafts(state.fleet.tree));
  on('unlocked', renderLocked);
  on(['orchestrator', 'view', 'fleet', 'settings'], renderOrchItem);
  on(['souffleur', 'settings', 'view'], renderSoufItem);
  on(['fleet', 'view'], renderOverItem);
  on('socket', (s) => {
    conn.className = 'dot ' + (s === 'open' ? 'online' : 'connecting');
    conn.title = s === 'open' ? tr('Connected') : tr('Reconnecting…');
  });
  on(['fleet', 'orchestrator'], renderTitle);
  renderTitle();
  renderSessions();
  renderOrchItem();
  renderSoufItem();
  renderOverItem();
  renderLocked();
}

export function toggleDrawer() {
  shell?.app.classList.toggle('drawer');
}

/**
 * After a restart the vault (SSH machines) is locked until the password is
 * entered. Signing in on the web does that; a paired phone opens it by itself,
 * except one paired before phones could: it asks once, here.
 */
let lockedToast = null;

function renderLocked() {
  const box = shell.locked;
  box.hidden = state.unlocked !== false;
  if (box.hidden) {
    lockedToast?.();
    lockedToast = null;
    return clear(box);
  }
  clear(
    box,
    h('div.row', icon('lock'), h('strong', tr('Machines locked'))),
    h('p', tr('Vicar restarted: your SSH machines come back once you enter the Vicar password. This phone opens them by itself from then on.')),
    h('div.row', h('input.input', { type: 'password', name: 'password', autocomplete: 'current-password', placeholder: tr('Vicar password'), 'aria-label': tr('Vicar password'), required: true }), h('button.btn.primary.small', { type: 'submit' }, tr('Unlock'))),
  );
}

async function unlockVault(ev) {
  ev.preventDefault();
  const input = ev.currentTarget.elements.password;
  try {
    await post('/api/unlock', { password: input.value });
    input.value = '';
    await refresh();
  } catch (err) {
    toast(err.message, { level: 'warn' });
    input.select();
  }
}

/** An agent waits for you or finished, while you look at something else. */
function tellBrowser({ session, from, to, task }) {
  const n = state.settings.notifications ?? {};
  const open = () => navigate(`#/s/${encodeURIComponent(session.id)}`);
  const at = { who: sessionTitle(session), machine: session.machine };
  if (to === 'blocked' && n.announceBlocked) notifyBrowser({ key: session.id, title: tr('{who} on {machine} needs your input.', at), urgent: true, open });
  else if (from === 'working' && (to === 'done' || task?.state === 'done') && n.announceDone && !findSession(session.id)?.orchestrator) notifyBrowser({ key: session.id, title: tr('{who} on {machine} is done.', at), body: task?.text ?? '', open });
}

/** How many wait for your answer, in the tab's title. */
function renderTitle() {
  const n = allSessions().filter((s) => s.status === 'blocked').length + (state.orchestrator?.confirms?.length ?? 0) + (state.orchestrator?.question ? 1 : 0);
  document.title = n ? `(${n}) Vicar` : 'Vicar';
}

/** What is going on where, with how many wait for you and how many new answers there are. */
function renderOverItem() {
  const { blocked, unread } = groupSessions(allSessions());
  clear(
    shell.overItem,
    icon('overview'),
    h('span.title.grow', tr('Overview')),
    unread.length ? h('span.count.done', { title: tr('Unread answers: {n}', { n: unread.length }) }, String(unread.length)) : null,
    blocked.length ? h('span.count.blocked', { title: tr('{n} waiting for you', { n: blocked.length }) }, String(blocked.length)) : null,
  );
  shell.overItem.classList.toggle('active', state.view.kind === 'overview');
  shell.memItem.classList.toggle('active', state.view.kind === 'memory');
  shell.histItem.classList.toggle('active', state.view.kind === 'history');
  // On a phone the menu button says so.
  root.classList.toggle('has-blocked', blocked.length > 0);
}

/** The orchestrator, and in a word what it is doing if that concerns you. */
function renderOrchItem() {
  const o = state.orchestrator;
  const own = o.brainSession ? findSession(o.brainSession) : null;
  const waits = own?.status === 'blocked' || o.confirms?.length || o.held || o.question;
  const note = waits ? tr('needs you') : o.busy ? tr('Thinking…') : null;
  clear(shell.orchItem, icon('conductor'), h('span.title.grow', 'Orchestrator'), note ? h('span.sub' + (waits ? '.warn' : ''), note) : null);
  shell.orchItem.title = (own?.status === 'blocked' ? tr('Needs you in its terminal') : brainLabel()) ?? tr('Talk or type to delegate');
  shell.orchItem.classList.toggle('active', state.view.kind === 'orchestrator');
}

/** The Souffleur: opens its view, and switches it on or off for the orchestrator's tasks. */
function renderSoufItem() {
  const s = souffleurStatus();
  const focused = shell.soufItem.contains(document.activeElement) && document.activeElement.role === 'switch';
  const toggle = h('button.toggle' + (s.warn ? '.warn' : ''), { type: 'button', role: 'switch', 'aria-checked': String(s.on), 'aria-label': tr('Souffleur for the orchestrator’s tasks'), title: s.title, onclick: toggleSouffleur });
  clear(shell.soufItem, h('button.nav-item', { title: `${s.text}. ${s.title}`, onclick: () => navigate('#/souffleur') }, icon('quill'), h('span.title.grow', 'Souffleur'), s.warn ? h('span.sub.warn', tr('check')) : null), toggle);
  shell.soufItem.classList.toggle('active', state.view.kind === 'souffleur');
  if (focused) toggle.focus();
}

// Machines whose sessions you folded away in the sidebar.
const folded = new Set(JSON.parse(localStorage.getItem('vicar.folded') ?? '[]'));

function foldMachine(id) {
  if (!folded.delete(id)) folded.add(id);
  localStorage.setItem('vicar.folded', JSON.stringify([...folded]));
  renderSessions();
}

function renderSessions() {
  const q = shell.filter.value.trim();
  const out = [];
  let total = 0;
  let news = 0;
  for (const m of state.fleet.tree) {
    const rows = [];
    const shut = !q && folded.has(m.id);
    let agents = 0;
    for (const w of m.workspaces ?? []) {
      const panes = w.panes.filter((p) => {
        if (p.orchestrator) return false; // that one is the Orchestrator item at the top
        if (!p.agent && !q) return false; // plain shells only show up when searching
        if (!q) return true;
        return matches(q, sessionFields(p, w, m));
      });
      if (!panes.length) continue;
      rows.push(h('div.ws-label', { title: w.label }, w.label));
      for (const p of panes) {
        if (p.agent) {
          total++;
          agents++;
        }
        const active = state.view.kind === 'session' && state.view.id === p.id;
        const unread = p.unread && !(active && !document.hidden);
        if (unread) news++;
        const status = shownStatus({ ...p, unread });
        const where = tildify(p.cwd) ?? '';
        const row = h(
          'button.session-row' + (active ? '.active' : '') + (unread ? '.unread' : ''),
          {
            title: `${agentName(p.agent)}${p.name ? ` "${p.name}"` : ''}${p.topic && p.title ? ` · ${p.title}` : ''} · ${m.label} · ${w.label}${where ? ` · ${where}` : ''}`,
            onclick: () => navigate(`#/s/${encodeURIComponent(p.id)}`),
          },
          h('span.glyph', glyph(p.agent)),
          h('span', { style: { minWidth: 0 } }, h('div.name', sessionTitle(p)), h('div.meta', [agentName(p.agent), folderName(p.cwd, w.label)].filter(Boolean).join(' · '))),
          h('span.row', { style: { gap: '6px' } }, 
            unread
              ? h('span.new-pill', { title: tr('Finished, you have not read the answer yet') }, tr('New'))
              : [status === 'blocked' ? h('span.status-text.blocked', tr(STATUS_LABEL.blocked)) : null, h(`span.dot.${status}`, { title: tr(status) })],
          ),
        );
        const name = sessionTitle(p);
        const del = m.status === 'online' && h('button.icon-btn.session-del', { type: 'button', title: tr('Delete session'), 'aria-label': tr('Delete “{name}”?', { name }), onclick: () => askCloseSession(p.id) }, icon('trash'));
        rows.push(h('div.session-item', { role: 'listitem' }, row, m.status === 'online' && p.agent && !p.orchestrator ? renameButton(p.id, 'icon-btn') : null, del || null));
      }
    }
    const err = m.status !== 'online' ? (m.error ?? (m.status === 'connecting' ? tr('Connecting…') : tr(m.status))) : null;
    if (!rows.length && !err && q) continue;
    out.push(
      h(
        'div.machine-group',
        h(
          'button.machine-label',
          { type: 'button', 'aria-expanded': String(!shut), title: shut ? tr('Show its sessions') : tr('Hide its sessions'), onclick: () => foldMachine(m.id) },
          h(`span.dot.${m.status}`),
          h('span.machine-name', m.label),
          err ? h('span.err', { title: err }, err) : null,
          shut && agents ? h('span.faint', String(agents)) : null,
          icon('chevron'),
        ),
        shut ? null : rows.length ? rows : !err ? h('div.empty-side', tr('No agents running here.')) : null,
      ),
    );
  }
  if (!state.fleet.tree.length) out.push(h('div.empty-side', tr('No machines yet. Add one in Settings.')));
  clear(shell.sessions, out);
  clear(shell.sessionCount, news ? h('span.new-pill', { title: tr('Unread answers: {n}', { n: news }) }, tr('{n} new', { n: news })) : null, h('span.badge', String(total)));
  // On a phone the list is behind the menu button: it says so there.
  root.classList.toggle('has-news', news > 0);
}

// ---------------------------------------------------------------- routing

function route() {
  const hash = location.hash || '#/';
  let view;
  if (hash.startsWith('#/s/')) view = { kind: 'session', id: decodeURIComponent(hash.slice(4)) };
  else if (/^#\/souffleur(\/|$)/.test(hash)) view = { kind: 'souffleur', path: decodeURIComponent(hash.slice(12)) };
  else if (hash === '#/memory') view = { kind: 'memory' };
  else if (/^#\/history(\/|$)/.test(hash)) view = { kind: 'history', path: hash.slice(10) };
  else if (hash === '#/overview') view = { kind: 'overview' };
  else view = { kind: 'orchestrator' };
  currentView?.destroy?.();
  set('view', view);
  const ctx = { socket, voice, navigate, toggleDrawer, openSettings };
  if (view.kind === 'session') currentView = new SessionView(view.id, ctx);
  else if (view.kind === 'souffleur') currentView = new SouffleurView(ctx, view.path);
  else if (view.kind === 'memory') currentView = new MemoryView(ctx);
  else if (view.kind === 'history') currentView = new HistoryView(ctx, view.path);
  else if (view.kind === 'overview') currentView = new OverviewView(ctx);
  else currentView = new OrchestratorView(ctx);
  clear(shell.main, currentView.el);
  currentView.mounted?.();
}

/** The next session that waits for you or has an answer you have not read. */
function goNext() {
  const next = nextNeeding(allSessions());
  if (next) navigate(`#/s/${encodeURIComponent(next.id)}`);
  else toast(tr('No other session needs you.'), { timeout: 2500 });
}

function quickSwitch() {
  openSwitcher({
    navigate,
    actions: [
      { title: tr('Next session that needs you'), icon: 'focus', keys: 'Ctrl+G', run: goNext },
      { title: tr('New session'), icon: 'plus', run: () => askNewSession({ navigate }) },
      { title: tr('When an agent is done…'), icon: 'branch', run: () => askChain() },
      { title: tr('History'), icon: 'clock', run: () => navigate('#/history') },
      { title: tr('Scheduled tasks'), icon: 'clock', run: () => openSettings('schedules') },
      { title: tr('Overview'), icon: 'overview', run: () => navigate('#/overview') },
      { title: 'Orchestrator', icon: 'conductor', run: () => navigate('#/') },
      { title: tr('Limits'), icon: 'gauge', run: () => openUsage() },
      { title: 'Souffleur', icon: 'quill', run: () => navigate('#/souffleur') },
      { title: tr('Memory'), icon: 'brain', run: () => navigate('#/memory') },
      { title: tr('Settings'), icon: 'settings', run: () => openSettings() },
    ],
  });
}

function installShortcuts() {
  window.addEventListener('keydown', (ev) => {
    // Behind a dialog the keys stay the browser's.
    if (document.querySelector('.modal-backdrop:not(.sw-backdrop)')) return;
    const ctrl = (ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey;
    const key = ev.key.toLowerCase();
    // Ctrl+K and Alt+J are the older keys for the same.
    if (ctrl && (key === 'f' || key === 'k')) {
      ev.preventDefault();
      if (!ev.repeat) quickSwitch();
    } else if ((ctrl && key === 'g') || (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === 'KeyJ')) {
      ev.preventDefault();
      if (!ev.repeat && !document.querySelector('.sw-backdrop')) goNext();
    }
  });
  // Hold Space to talk when no text field has focus.
  let spaceDown = false;
  const typing = (el) => el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  window.addEventListener('keydown', (ev) => {
    if (ev.code === 'Space' && !ev.repeat && !typing(document.activeElement) && !document.querySelector('.modal-backdrop')) {
      const session = state.view.kind === 'session' ? state.view.id : null;
      if (state.view.kind !== 'orchestrator' && !session) return;
      // In a session, Space on a button presses it.
      if (session && document.activeElement?.tagName === 'BUTTON') return;
      ev.preventDefault();
      spaceDown = true;
      if (session) return void voice.begin({ target: session });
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
      if (state.settings.voice.mode !== 'handsfree' || voice.target) voice.end();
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
    useLanguage(st.language);
    if (!st.setup) return showSetup();
    if (!st.authenticated) return showLogin();
    await enterApp();
  } catch (err) {
    if (err.status === 401) return showLogin();
    clear(root, h('div.auth', h('div.auth-card', h('h1.wordmark', 'Vicar'), h('p', tr('Cannot reach the server: {error}', { error: err.message })), h('button.btn', { onclick: () => location.reload() }, tr('Try again')))));
  }
}

start();
