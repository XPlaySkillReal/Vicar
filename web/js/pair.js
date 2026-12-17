// The page a pairing QR code opens when it is scanned with the phone's camera
// instead of the Vicar app: hand over to the app, or get it first. The code
// stays in the URL fragment, which browsers never send to the server.

import { h } from './dom.js';
import { setLanguage, tr } from './i18n.js';

const params = new URLSearchParams(location.hash.slice(1));
const code = params.get('c') ?? '';
const fp = params.get('fp') ?? '';

async function main() {
  const [status, app] = await Promise.all([
    fetch('/api/status').then((r) => r.json()).catch(() => ({})),
    fetch('/api/app').then((r) => r.json()).catch(() => ({})),
  ]);
  setLanguage(status.language);
  document.documentElement.lang = status.language ?? 'en';
  const android = /android/i.test(navigator.userAgent);
  const open = `vicar://pair?${new URLSearchParams({ u: location.origin, c: code, ...(fp ? { fp } : {}) })}`;
  document.getElementById('root').append(
    h(
      'div.pair-card',
      h('h1', tr('Pair the Vicar app')),
      code
        ? h('p', tr('This code pairs your phone with Vicar on {host}. It works once and only for a few minutes.', { host: location.host }))
        : h('p', tr('This link holds no pairing code. Show a new one in Vicar under Settings → Phone app.')),
      code && android ? h('a.btn.primary', { href: open }, tr('Open in the Vicar app')) : null,
      h('p.hint', tr('Already have the app? Scan the code from inside it, with “Scan code”.')),
      app.android ? h('a.btn', { href: '/api/app/android.apk', download: 'vicar.apk' }, tr('Download the Android app')) : null,
      h('p.hint', h('a', { href: 'https://github.com/XPlaySkillReal/Vicar/releases', rel: 'noopener' }, tr('All downloads and the source code'))),
    ),
  );
}

main();
