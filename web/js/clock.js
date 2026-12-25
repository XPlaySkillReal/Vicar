// The time where the user is, whatever clock the server runs on.

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** "22:30" as minutes since midnight. */
export const minutesOf = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** { minutes, weekday (0 = Sunday), day: "2026-03-01" } in `zone`; an unknown zone is the server's own. */
export function zonedNow(zone, now = new Date()) {
  const opts = { hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' };
  let format;
  try {
    format = new Intl.DateTimeFormat('en-US', { ...opts, timeZone: zone || undefined });
  } catch {
    format = new Intl.DateTimeFormat('en-US', opts);
  }
  const p = Object.fromEntries(format.formatToParts(now).map((x) => [x.type, x.value]));
  return { minutes: Number(p.hour) * 60 + Number(p.minute), weekday: DAYS.indexOf(p.weekday), day: `${p.year}-${p.month}-${p.day}` };
}

/** The zone of this browser. */
export const ownZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';

/** The moment (ms) a clock in `zone` shows `minutes` since midnight on `day`. */
export function zonedTime(zone, day, minutes) {
  const wall = Date.parse(`${day}T00:00:00Z`) + minutes * 60_000;
  let t = wall;
  // Twice: the first guess may lie on the other side of a clock change.
  for (let i = 0; i < 2; i++) {
    const at = zonedNow(zone, new Date(t));
    t += wall - (Date.parse(`${at.day}T00:00:00Z`) + at.minutes * 60_000);
  }
  return t;
}
