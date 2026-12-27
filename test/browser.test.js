// The page in a real browser, driven over its debugging port: what only shows
// there. Skipped where there is no Chrome or Chromium (CHROME names one).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import WebSocket from 'ws';
import { endWithTest } from './helpers.js';
import { cleanUp, dir, herdrWorld, setupCode, startVicar, until, PASSWORD } from './app-helpers.js';

const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'headless_shell'];
/** The Chromium that Playwright has downloaded, newest first, if there is one. */
function playwrightChrome() {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'ms-playwright');
  const versions = fs.existsSync(root) ? fs.readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort((x, y) => y.split('-')[1] - x.split('-')[1]) : [];
  return versions.flatMap((d) => ['chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'].map((f) => path.join(root, d, f)));
}
const onPath = (process.env.PATH ?? '').split(path.delimiter).flatMap((d) => names.map((n) => path.join(d, n)));
const bin = process.env.CHROME || [...onPath, ...playwrightChrome()].find((f) => fs.existsSync(f));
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
  await until(() => b.ev(`Boolean(document.querySelector('.auth input[name=password]'))`), 15_000);
  if (await b.ev(`Boolean(document.querySelector('.auth input[name=code]'))`)) {
    await b.focus('.auth input[name=code]');
    await b.type(setupCode());
  }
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

test('the orchestrator asks back: its question with the answers to pick, which then goes away', opts, async () => {
  const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');
  const { answerQuestion } = Orchestrator.prototype;
  const taps = [];
  Orchestrator.prototype.answerQuestion = (id, option) => taps.push([id, option]);
  try {
    await b.ev(`location.hash = '#/'`);
    const question = { id: 'q_1', text: 'Which shop do you mean?', why: 'Its data gets deleted.', options: ['The old one', 'The new one'] };
    const show = (q) => b.ev(`import('/js/store.js').then(({ state, set }) => set('orchestrator', { ...state.orchestrator, question: ${JSON.stringify(q)} }))`);
    await show(question);
    const buttons = `[...document.querySelectorAll('.ask-row button')]`;
    await until(() => b.ev(`${buttons}.length === 3`));
    assert.match(await b.ev(`document.querySelector('.confirm-card').innerText`), /Which shop do you mean\?\s+Its data gets deleted\./);
    if (process.env.SHOT_ASK) await b.shot(process.env.SHOT_ASK);
    await b.ev(`${buttons}[1].click()`);
    await b.ev(`${buttons}[2].click()`);
    await until(() => taps.length === 2);
    assert.deepEqual(taps, [['q_1', 1], ['q_1', null]]);
    await show(null);
    await until(() => b.ev(`!document.querySelector('.ask-row')`));
  } finally {
    Orchestrator.prototype.answerQuestion = answerQuestion;
  }
});

test('a comment on a changed line goes to the agent, and what you see can be committed', opts, async () => {
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(dir, '.gitignore'), '*\n!shop.js\n!.gitignore\n');
  fs.writeFileSync(path.join(dir, 'shop.js'), 'one\ntwo\n');
  git('add', '.');
  git('commit', '-qm', 'first');
  fs.writeFileSync(path.join(dir, 'shop.js'), 'one\nTWO\n');
  for (const p of ['w1:p1', 'w1:p2']) world.screens.set(p, '● Ready.\n\n❯ \n');
  world.status('w1:p2', 'idle');
  await b.ev(`location.hash = '#/s/' + encodeURIComponent('local/w1:p2')`);
  const button = (text, root = 'document') => `[...${root}.querySelectorAll('button')].find((x) => x.textContent.includes(${JSON.stringify(text)}))`;
  await until(() => b.ev(`Boolean(${button('Changes')})`));
  await b.ev(`${button('Changes')}.click()`);
  await until(() => b.ev(`document.querySelectorAll('.chg-line.add').length === 1`));
  await b.ev(`document.querySelector('.chg-line.add').click()`);
  await b.focus('.chg-note textarea');
  await b.type('lower case, please');
  await b.ev(`${button('Keep comment')}.click()`);
  // It is still there after a look at something else.
  await b.ev(`location.hash = '#/overview'`);
  await b.ev(`location.hash = '#/s/' + encodeURIComponent('local/w1:p2')`);
  await until(() => b.ev(`Boolean(${button('Changes')})`));
  await b.ev(`${button('Changes')}.click()`);
  await until(() => b.ev(`document.querySelector('.chg-line.add + .chg-note')?.textContent.includes('lower case')`));
  if (process.env.SHOT_CHANGES) await b.shot(process.env.SHOT_CHANGES);
  world.calls.length = 0;
  await b.ev(`${button('Send to the agent')}.click()`);
  await until(() => world.calls.some(([m]) => m === 'agent.prompt'));
  assert.match(world.calls.find(([m]) => m === 'agent.prompt')[1].text, /1\. shop\.js:2\n {3}> TWO\n {3}lower case, please/);
  await until(() => b.ev(`!document.querySelector('.chg-note') && document.querySelector('.chg-send').hidden`));
  await b.ev(`${button('Commit')}.click()`);
  await b.focus('#chg-msg');
  await b.type('shout');
  await b.ev(`${button('Commit', "document.querySelector('.dialog')")}.click()`);
  await until(() => git('log', '-1', '--format=%s').trim() === 'shout');
  await until(() => b.ev(`document.querySelector('.chg')?.textContent.includes('Nothing changed since')`));
});

test('the history shows what was done, and the forms for chains, copies and machines open', opts, async () => {
  await b.ev(`location.hash = '#/history'`);
  await until(() => b.ev(`[...document.querySelectorAll('.hist')].some((x) => x.textContent.includes('list the routes'))`));
  await b.focus('.hist-bar input');
  await b.type('no such words');
  await until(() => b.ev(`document.querySelector('.hist-list').textContent.includes('Nothing found')`));
  if (process.env.SHOT_HISTORY) {
    await b.ev(`(() => { const i = document.querySelector('.hist-bar input'); i.value = ''; i.dispatchEvent(new Event('input')); })()`);
    await until(() => b.ev(`Boolean(document.querySelector('.hist'))`));
    await b.shot(process.env.SHOT_HISTORY);
  }
  world.status('w1:p1', 'working');
  await until(() => b.ev(`import('/js/store.js').then(({ findSession }) => findSession('local/w1:p1').status === 'working')`));
  await b.ev(`import('/js/views/chain.js').then((m) => m.askChain())`);
  await until(() => b.ev(`document.querySelector('#ch-wait')?.value === 'done local/w1:p1'`));
  await b.ev(`(() => { const w = document.querySelector('#ch-who'); w.value = 'local/w1:p2'; w.dispatchEvent(new Event('change')); })()`);
  await b.focus('#ch-text');
  await b.type('then test it');
  if (process.env.SHOT_CHAIN) await b.shot(process.env.SHOT_CHAIN);
  await b.ev(`document.querySelector('.dialog button[type=submit]').click()`);
  await until(() => b.ev(`import('/js/store.js').then(({ state }) => state.plans.length === 1 && state.plans[0].what === 'then test it')`));
  await b.ev(`import('/js/views/remote-machine.js').then((m) => m.addRemote())`);
  await b.focus('#rm-label');
  await b.type('Build Server');
  await b.focus('#rm-host');
  await until(() => b.ev(`document.querySelector('.dialog .pubkey')?.textContent.includes('vicar-remote-build-server')`));
  if (process.env.SHOT_REMOTE) await b.shot(process.env.SHOT_REMOTE);
  await b.ev(`document.querySelector('.modal-backdrop').click()`);
  assert.deepEqual(b.errors, []);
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
