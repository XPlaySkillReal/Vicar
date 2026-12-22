// Quiet hours: when Vicar may speak up, and what waits until it may.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { tempDir } from './helpers.js';

const dir = (process.env.VICAR_DATA_DIR = tempDir('vicar-quiet-'));
const { isQuiet, mayInterrupt, quietPatch } = await import('../web/js/quiet.js');
const { Notifier } = await import('../src/notify.js');
const { Devices } = await import('../src/devices.js');
const { VoicePipeline } = await import('../src/voice/pipeline.js');

const night = { enabled: true, from: '22:00', to: '07:00', urgent: true, zone: 'UTC' };
const at = (time) => new Date(`2026-03-01T${time}:00Z`);

test('over midnight, within a day, in the zone of the user, and off', () => {
  assert.deepEqual(['21:59', '22:00', '03:00', '06:59', '07:00'].map((t) => isQuiet(night, at(t))), [false, true, true, true, false]);
  const noon = { ...night, from: '12:00', to: '13:00' };
  assert.deepEqual(['11:59', '12:30', '13:00'].map((t) => isQuiet(noon, at(t))), [false, true, false]);
  assert.equal(isQuiet({ ...night, zone: 'Asia/Tokyo' }, at('14:00')), true, '23:00 there');
  assert.equal(isQuiet({ ...night, zone: 'No/Where' }, at('12:00')) !== undefined, true);
  assert.equal(isQuiet({ ...night, enabled: false }, at('23:00')), false);
  assert.equal(isQuiet({ ...night, to: '22:00' }, at('22:00')), false, 'from = to is no time at all');
  assert.equal(isQuiet(undefined), false);
  assert.deepEqual([mayInterrupt(night, true, at('23:00')), mayInterrupt(night, false, at('23:00')), mayInterrupt({ ...night, urgent: false }, true, at('23:00'))], [true, false, false]);
  assert.equal(quietPatch({ from: '25:00' }), null);
  assert.equal(quietPatch({ other: 1 }), null);
  assert.ok(quietPatch({ enabled: true, from: '23:30', zone: 'Europe/Berlin' }));
});

test('phones: questions wait for the end, finished work becomes one line, your own requests come through', () => {
  const devices = new Devices(path.join(dir, 'devices.json'));
  devices.add({ name: 'Phone', platform: 'android' });
  let quiet = true;
  let urgentToo = false;
  const n = new Notifier({ devices, may: (urgent) => !quiet || (urgent && urgentToo) });
  const out = [];
  n.fanout = (ev) => out.push([ev.type, ev.kind ?? null, ev.key]);
  const ask = (key) => n.send({ kind: 'attention', key, title: 'Yes?' });
  ask('q:1');
  ask('q:2');
  n.send({ kind: 'tasks', key: 't:1', title: 'done' });
  n.send({ kind: 'tasks', key: 't:2', title: 'done' });
  n.send({ kind: 'replies', key: 'r:1', title: 'Vicar' });
  assert.deepEqual(out, []);
  assert.equal(n.isOpen('q:2'), true);
  n.clear('q:2'); // answered elsewhere meanwhile
  n.send({ kind: 'replies', key: 'r:2', title: 'Vicar', asked: true });
  urgentToo = true;
  ask('q:3');
  assert.deepEqual(out.splice(0), [['notify', 'replies', 'r:2'], ['notify', 'attention', 'q:3']]);
  n.release();
  assert.deepEqual(out, [], 'still quiet');
  quiet = false;
  n.release();
  assert.deepEqual(out.splice(0), [['notify', 'attention', 'q:1'], ['notify', 'tasks', 'quiet:tasks']]);
  n.release();
  assert.deepEqual(out, [], 'once');
  n.closeAll();
});

test('the voice: silent about events, not about what you asked or what waits for you', () => {
  const all = { enabled: true, from: '00:00', to: '23:59', urgent: true, zone: 'UTC' };
  if (!isQuiet(all)) return; // the one minute of the day it is not
  const orchestrator = new EventEmitter();
  const voice = new VoicePipeline({ settings: { get: () => ({ notifications: { quiet: all }, voice: { tts: {} } }) }, orchestrator, kroko: {}, tts: {}, hub: {} });
  const said = [];
  voice.speak = (t) => said.push(t.trim());
  const turn = (id, text, how) => {
    orchestrator.emit('speech.start', { id, ...how });
    orchestrator.emit('speech.delta', { id, delta: text });
    orchestrator.emit('speech.end', { id });
  };
  turn(1, 'It finished.', { unasked: true });
  turn(2, 'It asks.', { unasked: true, urgent: true });
  turn(3, 'Your answer.', {});
  orchestrator.emit('speech.say', { text: 'Said.' });
  assert.deepEqual(said, ['It asks.', 'Your answer.', 'Said.']);
});
