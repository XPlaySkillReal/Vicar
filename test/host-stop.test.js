// `vicar-host stop` ends the host of its own folder, never the service of another.

import assert from 'node:assert/strict';
import test from 'node:test';
import { stopHost } from '../host/src/stop.js';

/** The host that answers has process `up` (null: none does), the service process `main` (0: it is off). */
function world({ up, main }) {
  const did = [];
  const end = (pid) => pid === up && (up = null);
  return {
    did,
    probe: async () => (up ? { pid: up } : null),
    service: { mainPid: () => main, stop: () => (did.push('service'), end(main)) },
    kill: (pid, signal) => (did.push(`${signal} ${pid}`), end(pid)),
  };
}

test('a test instance is stopped without the service of the real host', async () => {
  const w = world({ up: 20, main: 10 });
  assert.equal(await stopHost({ ...w, ownFolder: true }), true);
  assert.deepEqual(w.did, ['SIGTERM 20']);
});

test('a test instance that is gone already leaves the service alone', async () => {
  const w = world({ up: null, main: 10 });
  assert.equal(await stopHost({ ...w, ownFolder: true }), false);
  assert.deepEqual(w.did, []);
});

test('the host of the service is stopped through systemd, which would start it again otherwise', async () => {
  for (const ownFolder of [false, true]) {
    const w = world({ up: 10, main: 10 });
    assert.equal(await stopHost({ ...w, ownFolder }), true);
    assert.deepEqual(w.did, ['service']);
  }
});

test('a service that does not answer yet is stopped, unless another folder was named', async () => {
  const w = world({ up: null, main: 10 });
  assert.equal(await stopHost(w), false);
  assert.deepEqual(w.did, ['service']);
});

test('without a service the host gets a signal', async () => {
  const w = world({ up: 20, main: 0 });
  assert.equal(await stopHost({ ...w, service: null }), true);
  assert.deepEqual(w.did, ['SIGTERM 20']);
});
