// Whether the provider still has a conversation in its prompt cache: then the
// next message costs little of your limit, otherwise all of it is read again.

import { tr } from '../i18n.js';

const LARGE = 30_000; // tokens; below that it does not matter

export function cacheText(t, now = Date.now()) {
  if (!t.cache?.until || t.status !== 'idle') return null;
  const left = t.cache.until - now;
  if (left > 0) return tr('Cached for {n} more min', { n: Math.max(1, Math.round(left / 60_000)) });
  return (t.context?.used ?? 0) > LARGE ? tr('Cache is cold: the next message reads everything again') : null;
}
