// The speech models are in memory only while a page of Vicar is open.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { tempDir } from './helpers.js';

process.env.VICAR_DATA_DIR = path.join(tempDir(), 'data');
const { Presence } = await import('../src/voice/presence.js');
const { Hub } = await import('../src/hub.js');
const { TtsService } = await import('../src/voice/tts.js');
const { SupertonicEngine } = await import('../src/voice/supertonic.js');
const { KrokoService } = await import('../src/voice/kroko.js');
const { ParakeetService } = await import('../src/voice/parakeet.js');

test('models load with the first page and go a while after the last one', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let pages = 0;
  const did = [];
  const p = new Presence({ present: () => pages > 0, load: () => did.push('load'), unload: () => did.push('unload'), graceMs: 1000 });
  const open = () => (pages++, p.arrived());
  const close = () => (pages--, p.left());
  open();
  open();
  close();
  t.mock.timers.tick(5000);
  assert.deepEqual(did.splice(0), ['load', 'load'], 'one page is still open');
  close();
  t.mock.timers.tick(900);
  open(); // a reload
  t.mock.timers.tick(5000);
  assert.deepEqual(did.splice(0), ['load']);
  close();
  t.mock.timers.tick(1000);
  assert.deepEqual(did, ['unload']);
});

test('a connection that no longer answers does not count as someone here', () => {
  const hub = new Hub({ fleet: new EventEmitter() });
  const page = (answers) => {
    const ws = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send() {}, close() {}, terminate: () => (ws.cut = true), ping: () => answers && ws.emit('pong') });
    hub.attach(ws);
    return ws;
  };
  let left = 0;
  hub.on('close', () => left++);
  const [awake, asleep] = [page(true), page(false)];
  hub.dropSilent();
  assert.equal(hub.clients.size, 2);
  hub.dropSilent();
  assert.equal(hub.clients.size, 1);
  assert.ok(asleep.cut && !awake.cut && left === 1 && hub.present);
  hub.closeAll();
});

test('nothing is loaded in advance while nobody is here', () => {
  const settings = { get: () => ({ voice: { stt: { engine: 'kroko', language: 'de' } } }) };
  let here = false;
  for (const [Service, load] of [[KrokoService, 'ensure'], [ParakeetService, 'load']]) {
    const s = new Service({ settings, needed: () => here });
    if (Service === ParakeetService) Object.defineProperty(s, 'active', { value: true });
    let asked = 0;
    s[load] = async () => void asked++;
    here = false;
    s.warm();
    assert.equal(asked, 0);
    here = true;
    s.warm();
    if (Service === ParakeetService) assert.equal(asked, 1);
  }
});

test('the voice: released after what is queued, and back at once for who returns while it loads', async (t) => {
  const real = SupertonicEngine.load;
  t.after(() => (SupertonicEngine.load = real));
  const loads = [];
  SupertonicEngine.load = () => new Promise((resolve) => loads.push(resolve));
  const engine = () => ({ alive: true, dispose() { this.alive = false; }, synth: async () => ({ pcm: new Int16Array(1), sampleRate: 44100 }) });
  const tick = () => new Promise((r) => setImmediate(r));
  const tts = new TtsService({ settings: { get: () => ({ language: 'de', voice: { unloadAfterMinutes: 0, tts: { engine: 'server', language: 'de', voiceDe: 'F1' } } }) } });

  // Also where the optional packages are missing.
  Object.defineProperty(tts, 'germanModel', { value: { available: () => true, installed: () => true, load: () => SupertonicEngine.load(), loadedAs: () => 'supertonic' } });

  tts.load().catch(() => {});
  await tick();
  await tts.release(); // everyone left while it loads
  const again = tts.load(); // and someone came back
  const first = engine();
  loads[0](first);
  await tick();
  assert.equal(first.alive, false);
  const second = engine();
  loads[1](second);
  assert.equal(await again, second);
  assert.equal(tts.germanError, null);

  let done = false;
  tts.synth('Hallo').then(() => (done = true));
  await tts.release(() => true);
  assert.ok(done && second.alive, 'someone came back meanwhile');
  await tts.release();
  assert.equal(second.alive, false);
  assert.equal(tts.german, null);
});

test('a voice that cannot load here fails again and again, and does not hang', async () => {
  const tts = new TtsService({ settings: { get: () => ({ language: 'de', voice: { unloadAfterMinutes: 0, tts: { engine: 'server', language: 'de', voiceDe: 'F1' } } }) } });
  Object.defineProperty(tts, 'germanModel', { value: { available: () => false, installed: () => false, loadedAs: () => 'supertonic' } });
  await assert.rejects(tts.load(), /optional packages/);
  assert.equal(tts.germanLoading, null);
  await tts.release();
  await assert.rejects(tts.load(), /optional packages/);
});
