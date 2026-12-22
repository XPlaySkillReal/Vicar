// Quiet hours: when Vicar does not speak up by itself, neither aloud nor on a
// phone or in the browser. Used by the server and the page. What you ask for
// yourself is answered as always.

import { TIME, minutesOf, zonedNow } from './clock.js';

export function isQuiet(quiet, now = new Date()) {
  if (!quiet?.enabled || !TIME.test(quiet.from) || !TIME.test(quiet.to)) return false;
  const [at, from, to] = [zonedNow(quiet.zone, now).minutes, minutesOf(quiet.from), minutesOf(quiet.to)];
  return from <= to ? at >= from && at < to : at >= from || at < to; // over midnight
}

/** Whether something may speak up now; `urgent`: someone waits for your answer. */
export const mayInterrupt = (quiet, urgent = false, now = new Date()) => !isQuiet(quiet, now) || (urgent && quiet.urgent !== false);

/** The settings from a request, or null when they are not valid. */
export function quietPatch(patch) {
  const ok = {
    enabled: (v) => typeof v === 'boolean',
    urgent: (v) => typeof v === 'boolean',
    from: (v) => TIME.test(v),
    to: (v) => TIME.test(v),
    zone: (v) => typeof v === 'string' && v.length < 65,
  };
  if (!patch || typeof patch !== 'object' || Object.entries(patch).some(([k, v]) => !Object.hasOwn(ok, k) || !ok[k](v))) return null;
  return patch;
}
