// Whether a Claude session's prompt cache is still warm: a small chip in the
// orchestrator's header and in the strip above every session.

import { h } from '../dom.js';
import { state, findSession } from '../store.js';
import { tr } from '../i18n.js';

/** "84k" */
export const tokensText = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

function span(ms) {
  const min = Math.max(1, Math.round(ms / 60000));
  if (min < 60) return tr('{n} min', { n: min });
  return min < 48 * 60 ? tr('{n} h', { n: Math.round(min / 60) }) : tr('{n} days', { n: Math.round(min / 1440) });
}

/** The chip, or null when Vicar does not know (other agents, nothing said yet). */
export function cacheChip(sessionId) {
  const c = state.cache?.[sessionId];
  if (!c) return null;
  const left = c.expiresAt - Date.now();
  // Every request renews it, so while the agent works it stays warm.
  const working = findSession(sessionId)?.status === 'working';
  const warm = working || left > 0;
  const n = tokensText(c.tokens);
  // Not seen by Vicar: it may have run out long ago.
  if (!working && warm && c.estimated) {
    return h('span.cache-chip', { title: tr('Vicar has not seen an answer in this session yet. After the next one it knows.') }, h('span.dot'), tr('Cache not measured yet'));
  }
  const lasts = span(c.lifetime);
  const title = [
    warm
      ? tr('The next message reuses the conversation so far (about {n} tokens) from the cache, which is much cheaper. Every message renews it.', { n })
      : tr('The next message reads the whole conversation (about {n} tokens) in again, which uses more of your limit.', { n }),
    c.measured ? tr('It lasts about {time} (measured pauses: {n}).', { n: c.measured, time: lasts }) : tr('Vicar has not measured a pause yet and assumes it lasts {time}.', { time: lasts }),
    c.estimated ? tr('Vicar did not see the last answer itself; it may be cold for longer.') : '',
  ];
  return h(
    `span.cache-chip.${warm ? 'warm' : 'cold'}`,
    { title: title.join(' ').trim() },
    h('span.dot'),
    working ? tr('Cache warm') : warm ? tr('Cache warm, {time} left', { time: span(left) }) : tr('Cache cold for {time}', { time: span(-left) }),
  );
}
