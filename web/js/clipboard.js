// Copying text, also where the browser has no clipboard API (a page without https).

import { h } from './dom.js';
import { toast } from './toast.js';
import { tr } from './i18n.js';

export async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // No clipboard without https: the old way.
    const t = h('textarea', { style: { position: 'fixed', opacity: 0 } }, text);
    document.body.append(t);
    t.select();
    const ok = document.execCommand('copy');
    t.remove();
    if (!ok) return toast(tr('Copying is blocked here. Select the text instead.'), { level: 'warn' });
  }
  toast(tr('Copied.'), { timeout: 1500 });
}
