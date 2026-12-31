import { signInAgain, staySignedIn, watchDesktopUpdate } from './desktop.js';
import { watchPhoneUpdate } from './phone-app.js';
import { askText } from './ask-words.js';
import { headline } from './headline.js';
import { ownZone } from './clock.js';
import { h, clear } from './dom.js';
import { get, post, put, Socket } from './api.js';
import { allThreads, emit, findThread, inApp, set, state, threadTitle } from './store.js';
import { Voice } from './voice.js';
import { toast } from './toast.js';
import { AutomationsView } from './views/automations.js';
import { HistoryView } from './views/history.js';
import { MemoryView } from './views/memory.js';
import { NewThreadView } from './views/new-thread.js';
import { OrchestratorView } from './views/orchestrator.js';
import { knownActions, runAction } from './views/actions.js';
import { openSettings } from './views/settings.js';
import { Sidebar } from './views/sidebar.js';
import { SouffleurView } from './views/souffleur.js';
import { ThreadView } from './views/thread.js';
import { UsageView } from './views/usage.js';
import { nextNeeding } from './find.js';
import { notifyBrowser } from './browser-notify.js';
import { openSwitcher } from './switcher.js';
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
  for (const key of ['settings', 'fleet', 'machines', 'unlocked', 'transcript', 'tasks', 'schedules', 'plans', 'overlaps', 'usage', 'orchestrator', 'souffleur', 'voice', 'vicarKey', 'devices']) set(key, boot[key]);
  applyTheme(boot.settings.ui?.theme ?? 'neutral');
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
        emit('rewatch');
        // Catch up on anything missed while disconnected.
        if (state.wasClosed) refresh();
      } else {
        state.wasClosed = true;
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
      action: { label: tr('Unlock'), run: () => (shell.app.classList.add('drawer'), shell.sidebar.locked.querySelector('input')?.focus()) },
    });
  }
  if (state.boot.damaged?.length) {
    toast(tr('These files were damaged, so Vicar started without them. They are still in its data folder: {files}', { files: state.boot.damaged.map((d) => d.kept).join(', ') }), {
      level: 'warn',
      timeout: 0,
      action: { label: tr('Got it'), run: () => post('/api/damaged/seen').catch(() => {}) },
    });
  }
  window.addEventListener('hashchange', route);
  route();
  installShortcuts();
  staySignedIn();
  watchDesktopUpdate();
  watchPhoneUpdate();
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
      pruneDrafts(msg.tree);
      tellAsks();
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
      if (msg.data.kind === 'event' && !msg.data.quiet && msg.data.state === 'done' && msg.data.text?.trim() && state.view.kind !== 'orchestrator') {
        toast(headline(msg.data.text), { kicker: 'Vicar', action: { label: tr('Open'), run: () => navigate('#/') }, timeout: 15000 });
      }
      break;
    }
    case 'transcript.ask': {
      const e = state.transcript.find((x) => x.id === msg.data.id);
      if (e) e.ask = msg.data.ask;
      emit('transcript', { op: 'ask', id: msg.data.id, entry: e });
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
    case 'plans':
      set('plans', msg.plans);
      break;
    case 'result':
      tellResult(msg);
      break;
    case 'overlaps':
      set('overlaps', msg.overlaps);
      break;
    case 'schedules':
      set('schedules', msg.schedules);
      break;
    case 'usage':
      set('usage', msg.usage);
      break;
    case 'settings':
      if (msg.settings.language !== getLanguage()) return location.reload();
      set('settings', msg.settings);
      applyTheme(msg.settings.ui?.theme ?? 'neutral');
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
    case 'voice.second-install':
      if (state.voice?.stt?.second) state.voice.stt.second.install = msg.install;
      set('secondInstall', msg.install);
      break;
    case 'voice.tts-install':
      if (state.voice?.tts?.german) state.voice.tts.german.install = msg.install;
      set('ttsInstall', msg.install);
      break;
    case 'notice':
      toast(msg.text, { level: msg.level });
      break;
    case 'ended':
      tellEnded(msg);
      break;
    case 'machine.install':
      emit('machineInstall', msg);
      break;
    case 'thread':
    case 'items':
      emit('threadItems', msg);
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
let lockedToast = null;

function buildShell() {
  const main = h('main.main');
  const sidebar = new Sidebar({ navigate, openSettings, quickSwitch, onUnlock: () => (lockedToast?.(), (lockedToast = null), refresh()) });
  const app = h('div.app', sidebar.el, h('div.drawer-shade', { onclick: () => app.classList.remove('drawer') }), main);
  clear(root, app);
  shell = { app, main, sidebar };
  tellAsks({ quiet: true });
}

function toggleDrawer() {
  shell?.app.classList.toggle('drawer');
}

const told = new Set(); // asks you were told about in this tab

/** An agent waits for you, while you look at something else. */
function tellAsks({ quiet = false } = {}) {
  const n = state.settings.notifications ?? {};
  const open = new Set();
  for (const t of allThreads()) {
    for (const ask of t.asks) {
      open.add(ask.id);
      if (told.has(ask.id)) continue;
      told.add(ask.id);
      if (quiet || !n.announceBlocked) continue;
      const go = () => navigate(`#/t/${encodeURIComponent(t.id)}`);
      const what = ask.kind === 'approval' ? askText(ask) : (ask.questions?.[0]?.question ?? '');
      notifyBrowser({ key: t.id, title: tr('{who} needs you', { who: threadTitle(t) }), body: what, urgent: true, open: go });
      // The orchestrator's page shows the question itself.
      if (state.view.id !== t.id && state.view.kind !== 'orchestrator') toast(what.slice(0, 200), { level: 'warn', kicker: tr('{who} needs you', { who: threadTitle(t) }), action: { label: tr('Open'), run: go }, timeout: 12000 });
    }
  }
  for (const id of told) if (!open.has(id)) told.delete(id);
}

function tellEnded({ session, state: how, task, more, quiet }) {
  if (more || quiet) return; // it goes on by itself, or is checked first
  const t = findThread(session.id);
  if (!t || t.role || how === 'interrupted' || !state.settings.notifications?.announceDone) return;
  const failed = how === 'error';
  notifyBrowser({ key: t.id, title: failed ? tr('{who} stopped with an error', { who: threadTitle(t) }) : tr('{who} is done', { who: threadTitle(t) }), body: failed ? (t.error ?? '') : (task?.text ?? ''), open: () => navigate(`#/t/${encodeURIComponent(t.id)}`) });
}

/** A result was checked or brought in. */
function tellResult({ session, title, text }) {
  if (state.settings.notifications?.announceDone) notifyBrowser({ key: session, title, body: text, open: () => navigate(`#/t/${encodeURIComponent(session)}`) });
}

// ---------------------------------------------------------------- routing

const PAGES = { memory: MemoryView, automations: AutomationsView, usage: UsageView };

function route() {
  const hash = location.hash || '#/';
  const [, page = '', rest = ''] = /^#\/([a-z]*)[/?]?(.*)$/.exec(hash) ?? [];
  // "#/s/…" is how phone apps before 1.1 link to a thread; with an id from before threads it leads nowhere.
  const isThread = page === 't' || (page === 's' && /(\/|%2f)t_/i.test(rest));
  const view = isThread ? { kind: 'thread', id: decodeURIComponent(rest) } : page in PAGES || ['new', 'souffleur', 'history'].includes(page) ? { kind: page, path: rest } : { kind: 'orchestrator' };
  currentView?.destroy?.();
  shell.app.classList.remove('drawer');
  set('view', view);
  const ctx = { socket, voice, navigate, toggleDrawer, openSettings };
  if (view.kind === 'thread') currentView = new ThreadView(view.id, ctx);
  else if (view.kind === 'new') currentView = new NewThreadView(ctx, view.path);
  else if (view.kind === 'souffleur') currentView = new SouffleurView(ctx, decodeURIComponent(view.path));
  else if (view.kind === 'history') currentView = new HistoryView(ctx, view.path);
  else if (PAGES[view.kind]) currentView = new PAGES[view.kind](ctx, view.path);
  else currentView = new OrchestratorView(ctx);
  clear(shell.main, currentView.el);
  currentView.mounted?.();
}

/** The next thread that waits for you or has an answer you have not read. */
function goNext() {
  const next = nextNeeding(allThreads());
  if (next) navigate(`#/t/${encodeURIComponent(next.id)}`);
  else toast(tr('No other thread needs you.'), { timeout: 2500 });
}

/** The commands of the project you are looking at. */
function commandsHere() {
  const t = state.view.kind === 'thread' && findThread(state.view.id);
  if (!t) return [];
  return knownActions(t).map((a) => ({ title: tr('Run: {name}', { name: a.name }), icon: 'terminal', fields: [a.command], run: () => runAction(t.id, a) }));
}

function quickSwitch() {
  openSwitcher({
    navigate,
    actions: [
      ...commandsHere(),
      { title: tr('New thread'), icon: 'plus', keys: 'Ctrl+J', run: () => navigate('#/new') },
      { title: tr('Next thread that needs you'), icon: 'focus', keys: 'Ctrl+G', run: goNext },
      { title: 'Orchestrator', icon: 'conductor', run: () => navigate('#/') },
      { title: tr('Usage'), icon: 'chart', run: () => navigate('#/usage') },
      { title: tr('Automations'), icon: 'clock', run: () => navigate('#/automations') },
      { title: tr('Memory'), icon: 'brain', run: () => navigate('#/memory') },
      { title: 'Souffleur', icon: 'quill', run: () => navigate('#/souffleur') },
      { title: tr('History'), icon: 'history', run: () => navigate('#/history') },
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
    // Ctrl+F is the older key for the same.
    if (ctrl && (key === 'f' || key === 'k')) {
      ev.preventDefault();
      if (!ev.repeat) quickSwitch();
    } else if (ctrl && key === 'j') {
      ev.preventDefault();
      if (!ev.repeat) navigate('#/new');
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
      const session = state.view.kind === 'thread' ? state.view.id : state.view.kind === 'new' ? 'new' : null;
      if (state.view.kind !== 'orchestrator' && !session) return;
      // In a thread, Space on a button presses it.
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
    if (!st.authenticated && !(await signInAgain())) return showLogin();
    await enterApp();
  } catch (err) {
    if (err.status === 401) return showLogin();
    clear(root, h('div.auth', h('div.auth-card', h('h1.wordmark', 'Vicar'), h('p', tr('Cannot reach the server: {error}', { error: err.message })), h('button.btn', { onclick: () => location.reload() }, tr('Try again')))));
  }
}

start();
