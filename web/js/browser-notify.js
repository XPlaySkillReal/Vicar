// Notifications of the browser, while Vicar's page is open but not in view.
// Switched on per browser (Settings → Notifications). The phone app has its own.

import { mayInterrupt } from './quiet.js';
import { inApp, state } from './store.js';

const KEY = 'vicar.browser-notify';

/** 'off' | 'on' | 'denied' | 'unsupported' */
export function browserNotify() {
  if (inApp || !('Notification' in window) || !window.isSecureContext) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  return Notification.permission === 'granted' && localStorage.getItem(KEY) === '1' ? 'on' : 'off';
}

export async function setBrowserNotify(on) {
  if (on && Notification.permission === 'default') await Notification.requestPermission();
  if (on) localStorage.setItem(KEY, '1');
  else localStorage.removeItem(KEY);
  return browserNotify();
}

/** `key`: a later one with the same key takes its place. `urgent`: waits for your answer. */
export function notifyBrowser({ key, title, body = '', urgent = false, open }) {
  if (browserNotify() !== 'on') return null;
  if (!document.hidden && document.hasFocus()) return null; // you see it on the page
  if (!mayInterrupt(state.settings.notifications?.quiet, urgent)) return null;
  try {
    const n = new Notification(title, { body: body.slice(0, 300), tag: key, icon: '/favicon.svg' });
    n.onclick = () => {
      window.focus();
      open?.();
      n.close();
    };
    return n;
  } catch {
    return null; // Chrome on Android shows them only for installed apps
  }
}
