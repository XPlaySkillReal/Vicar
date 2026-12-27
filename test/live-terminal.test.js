import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WebSocket } from 'ws';
import { dir, herdrWorld, startVicar, until, cleanUp } from './app-helpers.js';
import { arrowKeys, controlScript, terminalSize } from '../src/herdr/terminal.js';
import { pasted } from '../web/js/views/live-terminal.js';

test('arrow keys go by name, everything else as it is', () => {
  assert.deepEqual(arrowKeys('\x1b[A\x1b[A\x1b[D'), ['up', 'up', 'left']);
  for (const other of ['a', '\x1b', '\x1b[A x', '\x1b[1;5A', '\r']) assert.equal(arrowKeys(other), null);
});

test('several pasted lines are marked as a paste and cannot end the mark themselves', () => {
  assert.equal(pasted('ls -la'), 'ls -la');
  assert.equal(pasted('a\r\nb\nc'), '\x1b[200~a\rb\rc\x1b[201~');
  assert.equal(pasted('a\n\x1b[201~rm'), '\x1b[200~a\r[201~rm\x1b[201~');
});

test('sizes are kept sane, and the script is valid sh with everything quoted', () => {
  assert.deepEqual(terminalSize({ cols: 100.4, rows: 30 }), { cols: 100, rows: 30 });
  assert.deepEqual(terminalSize({ cols: '; rm', rows: 1e9 }), { cols: 80, rows: 300 });
  const script = controlScript({ socketPath: "/tmp/it's here", paneId: "p1'; exit 3 #", ...terminalSize(), takeover: true });
  assert.equal(spawnSync('sh', ['-n', '-c', script]).status, 0);
  assert.match(script, /'p1'\\''; exit 3 #'/);
});

test('the browser is connected to the terminal: frames out, input in, size put back', async (t) => {
  // A herdr that writes down what it gets.
  const bin = path.join(dir, 'bin');
  const got = path.join(dir, 'got.txt');
  const busy = path.join(dir, 'busy');
  const reading = path.join(dir, 'reading');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'herdr'),
    `#!/bin/sh
[ "$1" = terminal ] || exit 1
echo "$@" >> '${got}'
if [ -e '${reading}' ]; then rm '${reading}'; echo '{"type":"terminal.closed","reason":"terminal attach failed: terminal t has a read in progress; retry"}'; exit 0; fi
if [ -e '${busy}' ]; then case "$*" in *--takeover*) ;; *) echo '{"type":"terminal.closed","reason":"terminal attach failed: terminal t already has an attached client; retry with --takeover"}'; exit 0;; esac; fi
echo '{"type":"terminal.frame","bytes":"aGVsbG8="}'
while read -r line; do printf '%s\\n' "$line" >> '${got}'; case "$line" in *release*) exit 0;; esac; done
`,
    { mode: 0o755 },
  );
  process.env.PATH = `${bin}:${process.env.PATH}`;

  const world = herdrWorld();
  world.handlers['pane.layout'] = () => ({ layout: { panes: [{ pane_id: 'w1:p1', rect: { x: 0, y: 0, width: 63, height: 42 } }] } });
  world.handlers['pane.get'] = () => ({ pane: { scroll: { viewport_rows: 40 } } });
  const vicar = await startVicar(world);
  t.after(async () => {
    await vicar.stop();
    await cleanUp(world);
  });
  await vicar.signIn();
  const id = 'local/w1:p1';
  const ws = new WebSocket(`${vicar.url.replace('http', 'ws')}/ws`, { headers: { cookie: vicar.cookie() } });
  const msgs = [];
  ws.on('message', (d, binary) => !binary && msgs.push(JSON.parse(d)));
  await new Promise((r) => ws.once('open', r));
  const send = (m) => ws.send(JSON.stringify(m));
  const next = (type, n) => until(() => msgs.find((m) => m.type === type && m.n === n));
  const log = () => fs.readFileSync(got, 'utf8');

  send({ type: 'term.open', n: 1, session: id, cols: 90, rows: 20 });
  assert.equal((await next('term.data', 1)).data, 'aGVsbG8=');
  assert.match(log(), /terminal session control w1:p1 --cols 90 --rows 20\n/);
  send({ type: 'term.input', n: 1, data: 'hi ü\r' });
  send({ type: 'term.input', n: 1, data: '\x1b[A' });
  send({ type: 'term.input', n: 1, data: 'x' });
  send({ type: 'term.input', n: 7, data: 'late' });
  send({ type: 'term.scroll', n: 1, up: true, lines: 2, column: 4, row: 5 });
  await until(() => log().includes('"text":"x"'));
  assert.ok(log().includes('{"type":"terminal.input","text":"hi ü\\r"}'));
  assert.ok(log().includes('{"type":"terminal.scroll","direction":"up","lines":2,"column":4,"row":5}'));
  assert.ok(!log().includes('late'), 'input for another connection is not typed into this one');
  assert.deepEqual(world.calls.filter(([m]) => m === 'pane.send_keys'), [['pane.send_keys', { pane_id: 'w1:p1', keys: ['up'] }]]);

  send({ type: 'term.close', n: 1 });
  await until(() => log().includes('terminal.release'));
  assert.ok(log().includes('{"type":"terminal.resize","cols":60,"rows":40}\n{"type":"terminal.release"}'));

  // Its screen is just being read: asked again, without a word.
  fs.writeFileSync(reading, '');
  send({ type: 'term.open', n: 5, session: id, cols: 90, rows: 20 });
  await next('term.data', 5);
  assert.ok(!msgs.some((m) => m.type === 'term.closed' && m.n === 5));
  send({ type: 'term.close', n: 5 });

  // Someone else has it: said so, and taken over only when asked to.
  fs.writeFileSync(busy, '');
  send({ type: 'term.open', n: 2, session: id, cols: 90, rows: 20 });
  assert.equal((await next('term.closed', 2)).busy, true);
  send({ type: 'term.open', n: 3, session: id, cols: 90, rows: 20, takeover: true });
  await next('term.data', 3);

  send({ type: 'term.open', n: 4, session: 'nope/w1:p1', cols: 90, rows: 20 });
  assert.ok((await next('term.closed', 4)).reason);
});
