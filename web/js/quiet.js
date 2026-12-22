// Quiet hours: when Vicar does not speak up by itself, neither aloud nor on a
// phone or in the browser. Used by the server and the page. What you ask for
// yourself is answered as always.

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Minutes since midnight where the user is (`zone`, as their browser said). */
function minutesNow(zone, now) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: zone || undefined }).format(now);
  } catch {
    parts = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
  }
  const [h, m] = parts.split(':').map(Number);
  return h * 60 + m;
}

export function isQuiet(quiet, now = new Date()) {
  if (!quiet?.enabled || !TIME.test(quiet.from) || !TIME.test(quiet.to)) return false;
  const min = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  const [at, from, to] = [minutesNow(quiet.zone, now), min(quiet.from), min(quiet.to)];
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
