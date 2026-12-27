// When the automations run next, worked out as schedules.js and plans.js on
// the server do, so the page can show the coming days.

import { minutesOf, zonedNow, zonedTime } from './clock.js';

const DAY = 86_400_000;
const GRACE = 10 * 60_000; // a run may start this late (schedules.js)
export const AGENDA_DAYS = 7;

const dayAfter = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** The moments of `time` on `days` (0 = Sunday) in `zone`, today and the seven days after. */
function onDays({ zone, days, time }, now) {
  const here = zonedNow(zone, new Date(now));
  return Array.from({ length: 8 }, (_, i) => i)
    .filter((i) => days.includes((here.weekday + i) % 7))
    .map((i) => ({ day: dayAfter(here.day, i), at: zonedTime(zone, dayAfter(here.day, i), minutesOf(time)) }));
}

/** When a scheduled task runs in the coming week; none while it is off. */
export function scheduleTimes(s, now = Date.now()) {
  if (!s.enabled) return [];
  return onDays(s, now).filter((x) => x.day !== s.day && x.at > now - GRACE).map((x) => x.at);
}

/** Whether a plan waits for something to happen, not only for a time. */
export const waits = (p) => Boolean(p.online || p.offline || p.reach || p.done || p.after);

/** The local midnight `n` days after the one of `ms`. */
function midnight(ms, n = 0) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime();
}

/** Repeats within the day: named once, not on every day. */
export const steady = (p) => p.every?.ms < DAY && !waits(p);

/** When a plan runs before `end`. */
function planTimes(p, now, end) {
  if (!p.at || waits(p) || steady(p)) return [];
  if (p.every?.days) return [...new Set([p.at, ...onDays(p.every, now).map((x) => x.at).filter((at) => at > p.at)])];
  if (!p.every?.ms) return [p.at];
  const out = [];
  for (let at = p.at; at < end; at += p.every.ms) out.push(at);
  return out;
}

/** The coming days from today: [{ start, items: [{ at, id, schedule | plan }] }]. */
export function agenda(schedules, plans, now = Date.now()) {
  const days = Array.from({ length: AGENDA_DAYS }, (_, i) => ({ start: midnight(now, i), items: [] }));
  const end = midnight(now, AGENDA_DAYS);
  const all = [
    ...schedules.flatMap((s) => scheduleTimes(s, now).map((at) => ({ at, id: s.id, schedule: s }))),
    ...plans.flatMap((p) => planTimes(p, now, end).map((at) => ({ at, id: p.id, plan: p }))),
  ];
  for (const x of all.sort((a, b) => a.at - b.at)) {
    if (x.at < end) days.findLast((d, i) => i === 0 || d.start <= x.at).items.push(x);
  }
  return days;
}

/** Plans as chains: each that waits for no other plan, with all that follow it in order. */
export function chains(plans) {
  const after = (p) => plans.filter((x) => x.after?.id === p.id).flatMap((x) => [x, ...after(x)]);
  return plans.filter((p) => !plans.some((x) => x.id === p.after?.id)).map((p) => [p, ...after(p)]);
}
