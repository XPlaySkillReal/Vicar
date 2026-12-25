// The page in a real browser, driven over its debugging port: what only shows
// there. Skipped where there is no Chrome or Chromium (CHROME names one).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { endWithTest } from './helpers.js';
import { cleanUp, dir, herdrWorld, startVicar, until, PASSWORD } from './app-helpers.js';

const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'headless_shell'];
const bin = process.env.CHROME || (process.env.PATH ?? '').split(path.delimiter).flatMap((d) => names.map((n) => path.join(d, n))).find((f) => fs.existsSync(f));
const opts = { skip: bin ? false : 'no Chrome or Chromium here' };

const world = herdrWorld();
let v;
let b;

async function browser() {
  const proc = endWithTest(spawn(bin, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--remote-debugging-port=0', `--user-data-dir=${path.join(dir, 'chrome')}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] }));
  const url = await new Promise((resolve, reject) => {
    let out = '';
    proc.stderr.on('data', (d) => {
      out += d;
      const m = /DevTools listening on (ws:\S+)/.exec(out);
      if (m) resolve(m[1]);
    });
    proc.on('exit', () => reject(new Error(`the browser ended: ${out.slice(-500)}`)));
  });
  const ws = new WebSocket(url);
  await new Promise((r) => ws.on('open', r));
  let n = 0;
  const waiting = new Map();
  const errors = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.id) waiting.get(m.id)?.(m);
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? 'error');
  });
  const call = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      waiting.set(++n, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
      ws.send(JSON.stringify({ id: n, method, params, sessionId }));
    });
  const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
  await call('Runtime.enable', {}, sessionId);
  await call('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
  const ev = async (expression) => (await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
  return {
    ev,
    errors,
    go: (to) => call('Page.navigate', { url: to }, sessionId),
    shot: async (file) => fs.writeFileSync(file, Buffer.from((await call('Page.captureScreenshot', {}, sessionId)).data, 'base64')),
    type: (text) => call('Input.insertText', { text }, sessionId),
    enter: async () => {
      const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
      await call('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key }, sessionId);
      await call('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, sessionId);
    },
    focus: (sel) => until(() => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e?.focus(); return Boolean(e) && document.activeElement === e; })()`)),
    close: async () => {
      ws.close();
      const ended = new Promise((r) => proc.on('exit', r));
      proc.kill();
      await ended;
    },
  };
}

const signIn = async () => {
  await b.focus('.auth input[name=password]');
  await b.type(PASSWORD);
  if (await b.ev(`Boolean(document.querySelector('.auth input[name=repeat]'))`)) {
    await b.focus('.auth input[name=repeat]');
    await b.type(PASSWORD);
  }
  await b.enter();
  await until(() => b.ev(`Boolean(document.querySelector('.session-row'))`), 10_000);
};
const dialogue = (cmd) => ['Bash command', '', `  ${cmd}`, '', 'Do you want to proceed?', '❯ 1. Yes', '  2. Type something else', '  3. No', '', 'Esc to cancel'].join('\n');

before(async () => {
  if (!bin) return;
  v = await startVicar(world);
  b = await browser();
  await b.go(v.url);
  await signIn();
});
after(async () => {
  await b?.close();
  await v?.stop();
  await cleanUp(world);
});

test('Enter twice sends a message once', opts, async () => {
  const prompt = world.handlers['agent.prompt'];
  world.handlers['agent.prompt'] = async (p) => {
    await new Promise((r) => setTimeout(r, 400));
    return prompt(p);
  };
  await b.ev(`location.hash = '#/s/' + encodeURIComponent('local/w1:p2')`);
  await b.focus('.session-compose textarea');
  await b.type('run the tests');
  await b.enter();
  await b.enter();
  await until(() => b.ev(`document.querySelector('.session-compose textarea').value === ''`));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(world.calls.filter(([m]) => m === 'agent.prompt').length, 1);
  world.handlers['agent.prompt'] = prompt;
});

test('a half-typed answer survives another agent asking', opts, async () => {
  await b.ev(`location.hash = '#/s/' + encodeURIComponent('local/w1:p1')`);
  world.screens.set('w1:p1', dialogue('rm -rf build'));
  world.status('w1:p1', 'blocked');
  await b.focus('.session-ask .q-free input');
  await b.type('use port ');
  world.screens.set('w1:p2', dialogue('npm publish'));
  world.status('w1:p2', 'blocked');
  await until(async () => (await v.api('GET', '/api/bootstrap').catch(() => ({}))).body?.questions?.length === 2 || b.ev(`fetch('/api/bootstrap').then((r) => r.json()).then((x) => x.questions.length === 2)`));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await b.ev(`document.activeElement.value`), 'use port ');
});

test('a new answer on the overview is laid out, from its start', opts, async () => {
  await b.ev(`location.hash = '#/overview'`);
  // Only tasks given through Vicar keep their answer.
  const id = await b.ev(`fetch('/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd: '/srv/api', kind: 'claude', prompt: 'list the routes' }) }).then((r) => r.json()).then((r) => r.session)`);
  const pane = id.split('/')[1];
  const task = () => b.ev(`fetch('/api/bootstrap').then((r) => r.json()).then((x) => x.tasks.find((t) => t.text === 'list the routes')?.state)`);
  await until(task, 10_000);
  world.status(pane, 'working');
  await until(async () => (await task()) === 'working');
  world.screens.set(pane, ['❯ list the routes', '', '● Two routes are there now:', '', `  - GET /a ${'x '.repeat(30)}`, '  - POST /b', ''].join('\n'));
  world.status(pane, 'done');
  await until(() => b.ev(`document.querySelectorAll('.ov-text li').length === 2`));
  assert.match(await b.ev(`document.querySelector('.ov-text').innerText`), /^Two routes/);
  // The orchestrator's short version takes its place.
  await b.ev(`import('/js/store.js').then(({ state, set }) => set('tasks', state.tasks.map((t) => (t.text === 'list the routes' ? { ...t, brief: '- **Two routes** are live\\n- Open: **POST /b** has no test' } : t))))`);
  await until(() => b.ev(`document.querySelectorAll('.ov-text strong').length === 2`));
  if (process.env.SHOT) await b.shot(process.env.SHOT);
});

test('after a restart you sign in again, and what did not get through is in the message box', opts, async () => {
  await b.ev(`location.hash = '#/'`);
  await b.focus('.dock textarea');
  const port = new URL(v.url).port;
  await v.stop();
  await until(() => b.ev(`document.querySelector('.sidebar .side-head .dot').className.includes('connecting')`));
  await b.type('deploy the shop');
  await b.enter();
  process.env.VICAR_PORT = port;
  v = await startVicar(world);
  await until(() => b.ev(`Boolean(document.querySelector('.auth input[name=password]'))`), 15_000);
  await signIn();
  await until(() => b.ev(`document.querySelector('.dock textarea')?.value === 'deploy the shop'`));
  assert.deepEqual(b.errors, []);
});
