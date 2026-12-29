// The Linux desktop app around this page: is there a newer one on Vicar, and
// the way to get it. The app gives the page `window.vicarDesktop` (session.rs
// in desktop/): its version and update(), which fetches the new program,
// replaces the old one and starts it. Apps before 0.3 cannot do that; there,
// and on a PC without the app, the installer from Vicar does it.
//
// From 0.4 on the app also stays signed in: pair() lets it get a token of its
// own from Vicar, signIn() a new session for that. The page never sees the token.

import { get } from './api.js';
import { on, set, state } from './store.js';
import { tr } from './i18n.js';

const app = globalThis.window?.vicarDesktop ?? null;

/** True inside the desktop app, of any version. */
export const inDesktopApp = Boolean(app || globalThis.webkit?.messageHandlers?.vicarNotify);

const EVERY = 60 * 60_000;
const SOON = 60_000; // a connection that comes and goes is no reason to ask each time

/** "1.10.0" is newer than "1.9.3". */
export function isNewer(offered, installed) {
  const [a, b] = [offered, installed].map((v) => String(v).split('.').map(Number));
  const i = a.findIndex((n, k) => n !== (b[k] ?? 0));
  return i >= 0 && a[i] > (b[i] ?? 0);
}

/**
 * What to show: `installed` is null for an app that does not say its version,
 * `offer` is Vicar's answer at /api/app/desktop.
 */
export function updateFrom(installed, offer) {
  const newest = offer.version?.name ?? null;
  return { installed, newest, size: offer.version?.size ?? 0, installer: offer.installer ?? null, secure: offer.secure !== false, available: Boolean(newest) && (!installed || isNewer(newest, installed)), byItself: Boolean(installed) };
}

const SIGN_IN_MS = 20_000;

/**
 * The page is signed out, which is what a restart of Vicar does: the app signs
 * in with its token. False without one, or when Vicar no longer takes it.
 */
export function signInAgain(app_ = app, ms = SIGN_IN_MS) {
  if (!app_?.signIn) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms, false);
    app_.onsignin = (ok) => (clearTimeout(timer), resolve(ok === true));
    app_.signIn();
  });
}

/** Signed in with the password: from now on the app can do it itself. */
export async function staySignedIn() {
  if (!app?.pair) return;
  const status = await get('/api/status').catch(() => null);
  if (status?.authenticated && !status.desktop) app.pair();
}

/** Whether the installed app comes back from an update without any password. */
export const staysSignedIn = Boolean(app?.signIn);

let asked = 0;

export async function checkDesktopUpdate({ force = false } = {}) {
  const now = state.desktopUpdate;
  if (now?.busy || now?.checking || (!force && Date.now() - asked < SOON)) return;
  asked = Date.now();
  set('desktopUpdate', { ...now, checking: true, error: null });
  try {
    set('desktopUpdate', updateFrom(app?.version ?? null, await get('/api/app/desktop')));
  } catch (err) {
    // Asked in passing, nobody waits for the answer: the next time will do.
    set('desktopUpdate', { ...now, installed: app?.version ?? null, checking: false, error: force ? err.message : null });
  }
}

export function installDesktopUpdate() {
  if (!app || state.desktopUpdate?.busy) return;
  set('desktopUpdate', { ...state.desktopUpdate, busy: true, error: null });
  app.update();
}

/** Look now, every hour, and when Vicar is back: it may have brought a new app. */
export function watchDesktopUpdate() {
  if (!inDesktopApp) return;
  if (app) app.onfailed = (text) => set('desktopUpdate', { ...state.desktopUpdate, busy: false, error: tr('The update failed: {error}', { error: text }) });
  checkDesktopUpdate();
  setInterval(checkDesktopUpdate, EVERY);
  on('socket', (s) => s === 'open' && checkDesktopUpdate());
}
