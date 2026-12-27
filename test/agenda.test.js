// When the automations run in the coming days, as the page shows it.

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TZ = 'Europe/Berlin';
const { agenda, chains, scheduleTimes, steady } = await import('../web/js/agenda.js');
const { zonedNow } = await import('../web/js/clock.js');

const zone = 'Europe/Berlin';
const now = Date.parse('2026-03-25T09:00:00Z'); // a Wednesday, 10:00 in Berlin
const s = { id: 's', time: '08:00', days: [0, 1, 2, 3, 4, 5, 6], zone, enabled: true, day: '2026-03-25' };

test('a scheduled task: its next times, over the change to summer time', () => {
  const times = scheduleTimes(s, now);
  assert.equal(new Date(times[0]).toISOString(), '2026-03-26T07:00:00.000Z');
  assert.equal(new Date(times[3]).toISOString(), '2026-03-29T06:00:00.000Z');
  assert.ok(times.every((t) => zonedNow(zone, new Date(t)).minutes === 480));
  // Once a week, and today's is over: the one in seven days.
  assert.deepEqual(scheduleTimes({ ...s, days: [3] }, now).map((t) => new Date(t).toISOString()), ['2026-04-01T06:00:00.000Z']);
  assert.deepEqual(scheduleTimes({ ...s, enabled: false }, now), []);
  assert.equal(scheduleTimes({ ...s, time: '10:30', day: null }, now)[0], now + 30 * 60_000);
});

test('the week: tasks and plans by day; what waits for something or repeats all the time is not in it', () => {
  const H = 3_600_000;
  const plans = [
    { id: 'once', at: now + H },
    { id: 'often', at: now + H, every: { ms: H / 2 } },
    { id: 'twoDays', at: now + H, every: { ms: 48 * H } },
    { id: 'days', at: Date.parse('2026-03-27T08:00:00Z'), every: { days: [5, 6], time: '09:00', zone } },
    { id: 'box', at: now + H, online: { label: 'box' } },
    { id: 'late', at: now + 30 * 24 * H },
  ];
  const week = agenda([s], plans, now);
  assert.equal(week.length, 7);
  assert.deepEqual(week.map((d) => d.items.map((x) => x.id).join()), ['once,twoDays', 's', 's,days,twoDays', 's,days', 's,twoDays', 's', 's,twoDays']);
  assert.deepEqual(plans.filter(steady).map((p) => p.id), ['often']);
});

test('plans that follow each other are one chain', () => {
  const ids = chains([{ id: 'c', after: { id: 'b' } }, { id: 'a' }, { id: 'b', after: { id: 'a' } }, { id: 'x', after: { id: 'gone' } }]).map((c) => c.map((p) => p.id).join());
  assert.deepEqual(ids, ['a,b,c', 'x']);
});
