// The Android app around this page: is there a newer one on Vicar, and the way
// to get it. From 1.3 on the app names its version in the user agent and
// installs an update itself (vicar-app://update, home_screen.dart). Older apps
// do neither: there a link opens the download in the phone's browser.

import { get } from './api.js';
import { on, set, state } from './store.js';

const EVERY = 60 * 60_000;
const SOON = 60_000; // a connection that comes and goes is no reason to ask each time

/** The Android app behind a user agent, { name, code }; both null before 1.3. Null for anything else. */
export function androidApp(userAgent) {
  const m = /\bVicarApp\/([\d.]+)(?:\+(\d+))? \(android\)/.exec(userAgent ?? '');
  if (!m) return null;
  return m[2] ? { name: m[1], code: Number(m[2]) } : { name: null, code: null };
}

const app = androidApp(globalThis.navigator?.userAgent);

/** True inside the Android app, of any version. */
export const inAndroidApp = Boolean(app);

/** What to show; `info` is Vicar's answer at /api/app. */
export function phoneUpdateFrom(installed, info) {
  const newest = info.version;
  return {
    installed: installed.name,
    newest: newest?.name ?? null,
    size: info.size ?? 0,
    available: Boolean(newest) && (installed.code === null || newest.code > installed.code),
    byItself: installed.code !== null,
    // The page's own address is the app's proxy; the browser needs Vicar's.
    download: info.android && info.addresses?.[0] ? `${info.addresses[0]}/api/app/android.apk` : null,
  };
}

let asked = 0;

export async function checkPhoneUpdate({ force = false } = {}) {
  const now = state.phoneUpdate;
  if (!app || now?.checking || (!force && Date.now() - asked < SOON)) return;
  asked = Date.now();
  set('phoneUpdate', { ...now, checking: true, error: null });
  try {
    set('phoneUpdate', phoneUpdateFrom(app, await get('/api/app')));
  } catch (err) {
    // Asked in passing, nobody waits for the answer: the next time will do.
    set('phoneUpdate', { ...now, installed: app.name, checking: false, error: force ? err.message : null });
  }
}

/** Look now, every hour, and when Vicar is back: it may have brought a new app. */
export function watchPhoneUpdate() {
  if (!app) return;
  checkPhoneUpdate();
  setInterval(checkPhoneUpdate, EVERY);
  on('socket', (s) => s === 'open' && checkPhoneUpdate());
}
