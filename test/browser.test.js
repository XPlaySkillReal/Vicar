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
import { cleanUp, dir, fakeWorld, setupCode, startVicar, until, PASSWORD } from './app-helpers.js';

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

let world;
let one;
let two;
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
    size: (width, height) => call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 700 }, sessionId),
    go: (to) => call('Page.navigate', { url: to }, sessionId),
    /** Runs in every page from now on, before its own scripts. */
    inject: async (source) => (await call('Page.enable', {}, sessionId), (await call('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId)).identifier),
    uninject: (identifier) => call('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sessionId),
    shot: async (file) => fs.writeFileSync(file, Buffer.from((await call('Page.captureScreenshot', {}, sessionId)).data, 'base64')),
    type: (text) => call('Input.insertText', { text }, sessionId),
    enter: async () => {
      const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
      await call('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key }, sessionId);
      await call('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, sessionId);
    },
    key: async (key, code) => {
      for (const type of ['rawKeyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code }, sessionId);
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
  await until(() => b.ev(`Boolean(document.querySelector('.thread-list .thread-row'))`), 10_000);
};
const open = (id) => b.ev(`location.hash = '#/t/' + encodeURIComponent(${JSON.stringify(id)})`);
const button = (text, root = 'document') => `[...${root}.querySelectorAll('button')].find((x) => x.textContent.includes(${JSON.stringify(text)}))`;
const click = async (text, root) => {
  await until(() => b.ev(`Boolean(${button(text, root)}) && !${button(text, root)}.disabled`));
  await b.ev(`${button(text, root)}.click()`);
};
const box = '.composer-dock .composer-input';
const chat = () => b.ev(`document.querySelector('.chat').innerText`);

before(async () => {
  if (!bin) return;
  world = await fakeWorld();
  [one, two] = [await world.thread({ title: 'Fix login' }), await world.thread({ agent: 'codex', title: 'List the routes' })];
  // A saved prompt with two versions: only a model could make one here.
  const prompt = { id: 'p_1', title: 'One', target: 'auto', tags: [], status: 'draft', createdAt: 1, updatedAt: 1, revisions: [{ rev: 1, ts: 1, text: 'one', kind: 'enhance', input: 'one' }, { rev: 2, ts: 2, text: 'one two', kind: 'edit', from: 1 }] };
  fs.mkdirSync(path.join(process.env.VICAR_DATA_DIR, 'souffleur'), { recursive: true });
  fs.writeFileSync(path.join(process.env.VICAR_DATA_DIR, 'souffleur', 'prompts.json'), JSON.stringify({ items: [prompt] }));
  // For the test with the project "pr/shop": what was answered there about deploying it.
  const { paths } = await import('../src/config.js');
  const shop = path.join(fs.realpathSync(dir), 'pr', 'shop');
  fs.mkdirSync(path.dirname(paths.actions), { recursive: true });
  fs.writeFileSync(paths.actions, JSON.stringify([{ machineId: 'local', project: shop, commands: [], deploy: 'make wrong', healthOf: { x: 'https://shop.example.com/health' } }]));
  v = await startVicar(world);
  b = await browser();
  await b.go(v.url);
  await signIn();
});
after(async () => {
  await b?.close();
  await v?.stop();
  if (world) await cleanUp(world);
});

test('Enter twice sends a message once, and the answer is there, laid out', opts, async () => {
  const send = world.host.methods['thread.send'];
  world.host.methods['thread.send'] = async (p) => {
    await new Promise((r) => setTimeout(r, 400));
    return send(p);
  };
  await open(two);
  await b.focus(box);
  await b.type('- one\n- **two**');
  await b.enter();
  await b.enter();
  await until(() => b.ev(`document.querySelector('${box}').value === ''`));
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(world.got(two), ['- one\n- **two**']);
  await until(() => b.ev(`document.querySelectorAll('.chat .md strong').length > 0`));
  assert.match(await chat(), /You said/);
  world.host.methods['thread.send'] = send;
  if (process.env.SHOT) await b.shot(process.env.SHOT);
});

test('a page in the background says so, and when it is back', opts, async () => {
  await open(two);
  await until(() => b.ev(`Boolean(document.querySelector('${box}'))`));
  const sent = await b.ev(`(() => {
    const sent = [];
    const { send } = WebSocket.prototype;
    WebSocket.prototype.send = function (data) { if (String(data).includes('"hidden"')) sent.push(JSON.parse(data).hidden); return send.call(this, data); };
    for (const hidden of [true, false]) {
      Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }
    delete document.hidden;
    WebSocket.prototype.send = send;
    return sent.join();
  })()`);
  assert.equal(sent, 'true,false');
});

test('the orchestrator page counts an agent at work that has no task from it', opts, async () => {
  const id = await world.thread({ title: 'On its own', text: 'hold' });
  await b.ev(`location.hash = '#/'`);
  await until(() => b.ev(`document.querySelector('.agents-box')?.innerText.includes('On its own')`));
  assert.match(await b.ev(`document.querySelector('.agents-box').innerText`), /^1 agent at work for you\s+On its own\s+working/);
  world.drivers.find((d) => `local/${d.thread.id}` === id).finish();
  await until(() => b.ev(`!document.querySelector('.agents-box')`));
  await world.host.call('thread.delete', { thread: id.replace('local/', '') });
});

test('a half-typed answer survives another agent asking; then it is the answer', opts, async () => {
  await world.host.call('thread.send', { thread: one.replace('local/', ''), text: 'question' });
  await open(one);
  await until(() => b.ev(`document.querySelectorAll('.ask-card .option').length === 2`));
  await b.focus('.ask-card input');
  await b.type('green ');
  await world.host.call('thread.send', { thread: two.replace('local/', ''), text: 'approve' });
  await until(() => b.ev(`document.querySelectorAll('.thread-list .state.waiting').length === 2`));
  assert.equal(await b.ev(`document.activeElement.value`), 'green ');
  await b.enter();
  await click('L', "document.querySelector('.ask-card')");
  await click('Send answer');
  const { replies } = world.drivers.find((d) => `local/${d.thread.id}` === one);
  await until(() => replies.length);
  assert.deepEqual(replies, [{ answers: { 'Which color?': 'green', 'Which sizes?': ['L'] } }]);

  // Words typed below an approval turn it down and say why.
  await open(two);
  await until(() => b.ev(`Boolean(document.querySelector('.ask-card .cmd'))`));
  await b.focus(box);
  await b.type('keep the build');
  await b.enter();
  const other = world.drivers.find((d) => `local/${d.thread.id}` === two);
  await until(() => other.replies.length);
  assert.deepEqual(other.replies, [{ decision: 'deny', message: 'keep the build' }]);
});

test('a plan of a thread you started yourself waits with the orchestrator, too', opts, async () => {
  const cwd = path.join(dir, 'plans');
  fs.mkdirSync(cwd, { recursive: true });
  const id = await world.thread({ cwd, title: 'Own plan' });
  const thread = id.replace('local/', '');
  await b.ev(`location.hash = '#/'`);
  await world.host.call('thread.send', { thread, text: 'plan' });
  const card = `[...document.querySelectorAll('.ask-card')].find((x) => x.innerText.includes('Own plan'))`;
  await until(() => b.ev(`Boolean(${card}?.querySelector('.plan-body'))`));
  assert.match(await b.ev(`${card}.innerText`), /Do it[\s\S]*Implement/);
  // Work that was checked before stays on the page, to be brought in.
  const gate = { at: 1, turn: 't', own: true, into: 'main', to: ['merge'], head: 'h', tree: 't', files: 2, add: 3, del: 1, checks: [], look: 'clean', problems: [] };
  const tasks = (list) => b.ev(`import('/js/store.js').then(({ set }) => set('tasks', ${JSON.stringify(list)}))`);
  await tasks([{ id: 'x', sessionId: id, text: 'x', gate, state: 'done', createdAt: 1, updatedAt: 1 }]);
  assert.match(await b.ev(`document.querySelector('.result-card')?.innerText ?? ''`), /ready[\s\S]*Own plan[\s\S]*Merge/);
  assert.equal(await b.ev(`Boolean(${card})`), true);
  await tasks([]);
  // Two quick clicks send one answer: the first one disables the buttons.
  const { 'thread.implement': implement } = world.host.methods;
  let sent = 0;
  world.host.methods['thread.implement'] = (p) => (sent++, implement(p));
  await b.ev(`(() => { const go = [...${card}.querySelectorAll('button')].find((x) => x.textContent === 'Implement'); go.click(); go.click(); })()`);
  await until(() => b.ev(`!${card}`));
  world.host.methods['thread.implement'] = implement;
  assert.equal(sent, 1);
  await world.host.call('thread.delete', { thread });
});

test('a plan is a card; carried out in a new thread, that one opens', opts, async () => {
  await open(one);
  await b.focus(box);
  await b.type('plan');
  await b.enter();
  await click('Implement in a new thread', "document.querySelector('.chat')");
  await until(() => b.ev(`location.hash.startsWith('#/t/') && !location.hash.includes(encodeURIComponent(${JSON.stringify(one)}))`));
  await until(async () => (await chat()).includes('You said'));
  await until(() => b.ev(`document.querySelectorAll('.thread-list .thread-row').length === 3`));
});

test('the usage page: how much is used of the limits, on a wide and a narrow page, read when it opens', opts, async () => {
  const h = 3600e3;
  const now = Date.now();
  world.agents.known = [
    { agent: 'claude', at: now, plan: 'max', account: { email: 'me@example.com' }, limits: [{ id: 'five_hour', used: 64, resetsAt: now + 3.2 * h }, { id: 'seven_day', used: 38, resetsAt: now + 80 * h }, { id: 'seven_day_fable', label: 'Fable', used: 12, resetsAt: now + 80 * h }] },
    { agent: 'codex', at: now, plan: 'plus', credits: 2, limits: [{ id: '300m', used: 0, resetsAt: 0 }, { id: '10080m', used: 91, resetsAt: now + 30 * h }] },
  ];
  const shot = async (name) => {
    if (!process.env.SHOTS) return;
    await b.ev(`document.querySelectorAll('.toast').forEach((x) => x.remove()); new Promise((r) => setTimeout(r, 300))`);
    await b.shot(path.join(process.env.SHOTS, `${name}.png`));
  };
  const useds = () => b.ev(`[...document.querySelectorAll('.limit-card .limit-used b')].map((x) => x.textContent).join(' ')`);
  const fits = async () => assert.equal(await b.ev(`(() => { const p = document.querySelector('.page'); return p.scrollWidth <= p.clientWidth && document.documentElement.scrollWidth <= innerWidth; })()`), true, 'nothing sticks out');
  // What it reads in the first second gets lost on the way: the page tries again by itself.
  await b.ev(`(() => { const real = (window.realFetch = window.fetch); const until = Date.now() + 1000; window.lost = 0; window.fetch = (url, ...more) => (String(url).includes('/api/usage/limits') && Date.now() < until ? (window.lost++, Promise.reject(new TypeError('Failed to fetch'))) : real(url, ...more)); })()`);
  await b.ev(`location.hash = '#/usage'`);
  await until(async () => (await useds()) === '64% 38% 12% 0% 91%');
  assert.ok(await b.ev('window.lost > 0'));
  await b.ev('void (window.fetch = window.realFetch)');
  await fits();
  await shot('wide');

  // One click keeps the details open; the address is hidden until asked for.
  await b.ev(`document.querySelector('.limit-seg').click()`);
  assert.match(await b.ev(`document.querySelector('.limit-pop').innerText`), /64%/);
  assert.match(await b.ev(`getComputedStyle(document.querySelector('.hidden-mail')).filter`), /blur/);
  await shot('details');
  await b.ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await until(() => b.ev(`!document.querySelector('.limit-pop')`));

  await b.size(390, 844);
  await until(() => b.ev(`getComputedStyle(document.querySelector('.limit-row')).display === 'flex' && getComputedStyle(document.querySelector('.usage-pick')).display === 'block'`));
  await fits();
  await shot('narrow');
  await b.ev(`document.querySelector('.limit-row').click()`);
  assert.equal(await b.ev(`(() => { const r = document.querySelector('.limit-pop').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; })()`), true);
  await shot('narrow-details');
  await b.size(1400, 900);

  // Refresh asks the agents; the other tabs are a key away, and the page remembers the last one.
  world.agents.known[0].limits[0].used = 70;
  await b.ev(`document.querySelector('.usage-tools .icon-btn').click()`);
  await until(async () => (await useds()).startsWith('70%'));
  await b.ev(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }))`);
  await until(() => b.ev(`Boolean(document.querySelector('.figures'))`));
  await shot('cost');
  await open(one);
  await until(() => b.ev(`Boolean(document.querySelector('.det-limits'))`));
  assert.equal(await b.ev(`document.querySelector('.det-limits summary .limit-value').textContent`), '38%', 'folded: the week, as used');
  await b.ev(`document.querySelector('.det-limits summary').click()`);
  await until(() => b.ev(`document.querySelectorAll('.det-limits[open] .limit-tile').length === 3`));
  const tiles = await b.ev(`[...document.querySelectorAll('.limit-tile')].map((x) => [x.querySelector('.limit-value').textContent, x.querySelector('.tile-fill').style.width, x.title.split('\\n')[0].split(': ')[1]].join(' '))`);
  assert.deepEqual(tiles, ['70% 70% 70% used', '38% 38% 38% used', '12% 12% 12% used']);
  await shot('thread');
  await b.ev(`document.querySelector('.limit-tile').click()`);
  await until(async () => (await useds()).startsWith('70%'));
  if (process.env.SHOTS) {
    // Several accounts and a failure, in German.
    await b.ev(`Promise.all([import('/js/store.js'), import('/js/i18n.js')]).then(([s, i]) => { i.setLanguage('de'); const u = structuredClone(s.state.usage); s.set('usage', [...u, { ...u[0], machineId: 'm2', machine: 'server-two', account: { email: 'team@example.org' }, plan: 'pro', limits: [{ id: 'five_hour', used: 20, resetsAt: Date.now() + ${h} }, { id: 'seven_day', used: 100, resetsAt: Date.now() + ${50 * h} }] }, { machineId: 'm2', machine: 'server-two', agent: 'agy', at: 1, limits: [], error: 'Antigravity did not tell its limits' }]); })`);
    await shot('pooled');
    await b.size(390, 844);
    await shot('pooled-narrow');
    await b.ev(`document.documentElement.dataset.theme = 'neutral-dark'`);
    await b.size(1400, 900);
    await shot('dark');
    await b.size(1400, 900);
    await b.ev(`import('/js/i18n.js').then((i) => i.setLanguage('en'))`);
  }
  assert.deepEqual(b.errors, []);
});

// After the usage page: that needs to be opened for the first time.
test('what an agent of the orchestrator asks is a card there, then one line; and the window never scrolls', opts, async () => {
  const cwd = path.join(dir, 'asks');
  fs.mkdirSync(cwd, { recursive: true });
  const [id, busy] = [await world.thread({ cwd, title: 'Clean up' }), await world.thread({ cwd, title: 'Long job' })];
  const store = (body) => b.ev(`import('/js/store.js').then(({ state, set, emit }) => { ${body} })`);
  await b.ev(`location.hash = '#/'`);
  await world.host.call('thread.send', { thread: busy.replace('local/', ''), text: 'hold' });
  await world.host.call('thread.send', { thread: id.replace('local/', ''), text: 'approve' });
  const card = `[...document.querySelectorAll('.ask-card')].find((x) => x.innerText.includes('Clean up'))`;
  await until(() => b.ev(`Boolean(${card})`));
  await store(`set('tasks', ${JSON.stringify([id, busy].map((sessionId, i) => ({ id: `x${i}`, sessionId, text: 'x', gate: null, state: 'working', createdAt: 1, updatedAt: 1 })))})`);
  // The server's note of it in the conversation: hidden as long as the card is there.
  const [asked] = world.get(id).summary().asks;
  const note = { id: 'e_ask', role: 'assistant', text: 'x', ts: Date.now(), ask: { id: asked.id, session: id, agent: 'claude', name: 'Clean up', kind: 'approval', what: 'command', detail: 'rm -rf build', state: 'open' } };
  // A long conversation: with a short one the box would be in view anyway, and nothing could stick out.
  const talk = Array.from({ length: 30 }, (_, i) => ({ id: `e_t${i}`, role: 'assistant', text: `Line ${i}`, ts: 1 }));
  await store(`state.transcript.push(...${JSON.stringify(talk)}); emit('transcript')`);
  await store(`state.transcript.push(${JSON.stringify(note)}); emit('transcript', { op: 'add', entry: state.transcript.at(-1) })`);
  const line = `[...document.querySelectorAll('.orch-reply:not([hidden]) .asked')].map((x) => x.innerText).join()`;
  assert.equal(await b.ev(line), '');
  assert.match(await b.ev(`${card}.innerText`), /Clean up[\s\S]*Needs your OK\s+Run a command\s+rm build\s+\$ rm -rf build\s+Allow/);

  // Labels for screen readers in the box of agents once stuck out of the chat and made the window longer.
  await until(() => b.ev(`Boolean(document.querySelector('.agents-box .stepper'))`));
  // Without the guard on .app: nothing may stick out in the first place. The message box stays in view.
  await b.ev(`document.head.append(Object.assign(document.createElement('style'), { id: 'bare', textContent: '.app { overflow: visible !important }' }))`);
  const views = { '#/': '.agents-box', [`#/t/${encodeURIComponent(id)}`]: '.ask-card', '#/new': '.composer-card', '#/usage': '.page', '#/automations': '.page', '#/memory': '.page', '#/souffleur': '.page', '#/history': '.page' };
  for (const [hash, sel] of Object.entries(views)) {
    await b.ev(`location.hash = ${JSON.stringify(hash)}`);
    await until(() => b.ev(`Boolean(document.querySelector('.main ${sel}'))`));
    for (const [w, h] of [[1800, 580], [1400, 420], [900, 500], [390, 844], [390, 420]]) {
      await b.size(w, h);
      const over = await b.ev(`(() => { const d = document.scrollingElement; scrollTo(0, 9999); const box = document.querySelector('.composer-card')?.getBoundingClientRect(); return [d.scrollHeight - d.clientHeight, d.scrollTop, box ? box.bottom <= innerHeight && box.top >= 0 : true].join(); })()`);
      assert.equal(over, '0,0,true', `${hash} at ${w}x${h}`);
    }
  }
  await b.ev(`document.getElementById('bare').remove()`);
  await b.ev(`location.hash = '#/'`);
  await until(() => b.ev(`Boolean(${card})`));
  await b.size(1400, 900);

  // An entry comes a moment before the fleet with its card: it is not shown as a line in between.
  await store(`state.transcript.push({ ...state.transcript.at(-1), id: 'e_soon', ts: Date.now() + 3600_000, ask: { ...state.transcript.at(-1).ask, id: 'soon' } }); emit('transcript', { op: 'add', entry: state.transcript.at(-1) })`);
  assert.equal(await b.ev(line), '');
  await until(async () => /Needs your OK/.test(await b.ev(line))); // by itself after 3 s: no card came, its machine is away
  await store(`state.transcript.pop(); emit('transcript')`);
  await store(`set('orchestrator', { ...state.orchestrator, confirms: [{ id: 'c1', title: 'Push it', detail: '' }] })`);
  assert.equal(await b.ev(`document.querySelector('[role=alertdialog]')?.getAttribute('aria-label')`), 'Push it');
  await store(`set('orchestrator', { ...state.orchestrator, confirms: [] })`);

  await click('Deny and say why', card);
  await b.focus('.ask-say input');
  await b.type('keep it');
  // Enter twice sends it once, as with two clicks: the first one disables the whole card.
  const { 'thread.answer': answer } = world.host.methods;
  let sent = 0;
  world.host.methods['thread.answer'] = async (p) => (sent++, await new Promise((r) => setTimeout(r, 300)), answer(p));
  await b.enter();
  await b.enter();
  const { replies } = world.drivers.find((d) => `local/${d.thread.id}` === id);
  await until(() => replies.length);
  assert.deepEqual(replies, [{ decision: 'deny', message: 'keep it' }]);
  assert.equal(sent, 1);
  world.host.methods['thread.answer'] = answer;
  await until(() => b.ev(`!${card}`));
  await store(`const e = state.transcript.at(-1); e.ask = { ...e.ask, state: 'answered', reply: { decision: 'deny', message: 'keep it' } }; emit('transcript', { op: 'ask', id: e.id, entry: e })`);
  assert.match(await b.ev(line), /Denied\s+\S*\s*Clean up\s+rm -rf build\s+“keep it”/);
  await store(`state.transcript.splice(-1 - 30); set('tasks', []); emit('transcript')`);
  world.drivers.find((d) => `local/${d.thread.id}` === busy).finish();
  for (const t of [id, busy]) await world.host.call('thread.delete', { thread: t.replace('local/', '') });
});

test('the sidebar: active threads by server and folder; one put aside is an earlier session', opts, async () => {
  const id = await world.thread({ title: 'Put aside' });
  const row = `[...document.querySelectorAll('.thread-list .thread-row')].find((x) => x.textContent.includes('Put aside'))`;
  const under = () => b.ev(`((r) => r && [r.closest('.side-section').querySelector('h2, summary').textContent, r.closest('.side-place').querySelector('h3').textContent, r.parentElement.querySelector('h4').textContent].join('|'))(${row})`);
  await until(under);
  const [section, server, folder] = (await under()).split('|');
  assert.match(section, /^Active/);
  assert.ok(server && folder);
  const settle = (settled) => b.ev(`fetch('/api/threads/' + encodeURIComponent(${JSON.stringify(id)}), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"settled":${settled}}' }).then((r) => r.status)`);
  assert.equal(await settle(true), 200);
  await until(() => b.ev(`!${row}`));
  await b.ev(`document.querySelector('details.side-section summary').click()`);
  await until(async () => (await under())?.startsWith('Earlier sessions'));
  await b.ev(`document.querySelector('details.side-section summary').click()`);
  await until(() => b.ev(`!${row}`));
  assert.equal(await settle(false), 200);
  await until(async () => (await under())?.startsWith('Active'));
  await world.host.call('thread.delete', { thread: id.replace('local/', '') });
  await until(() => b.ev(`!${row}`));
});

test('messages for a busy agent wait in line; a subagent has a view of its own', opts, async () => {
  const id = await world.thread({ title: 'Long work' });
  await until(() => b.ev(`document.querySelectorAll('.thread-list .thread-row').length === 4`));
  await open(id);
  await until(() => b.ev(`document.querySelector('.bar-title')?.textContent === 'Long work'`));
  await b.focus(box);
  await b.type('subagent');
  await b.enter();
  await until(() => b.ev(`document.querySelectorAll('.agent-row').length === 1`));
  await b.ev(`document.querySelector('.agent-row').click()`);
  await until(() => b.ev(`document.querySelector('.thread-side').innerText.includes('All fine')`));
  await b.focus(box);
  await b.type('hold');
  await b.enter();
  await until(() => world.got(id).includes('hold'));
  await b.type('and then this');
  await until(() => b.ev(`document.querySelector('${box}').value === 'and then this' && !document.querySelector('.go').disabled`));
  await b.enter();
  await until(() => b.ev(`document.querySelectorAll('.queue-row').length === 1`));
  assert.equal(world.got(id).length, 2);
  world.drivers.find((d) => `local/${d.thread.id}` === id).finish();
  await until(() => world.got(id).includes('and then this'));
  await until(() => b.ev(`document.querySelector('.queue').hidden`));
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
    const buttons = `[...document.querySelectorAll('.ask-card button')]`;
    await until(() => b.ev(`${buttons}.length === 3`));
    assert.match(await b.ev(`document.querySelector('.ask-card').innerText`), /Which shop do you mean\?\s+Its data gets deleted\./);
    if (process.env.SHOT_ASK) await b.shot(process.env.SHOT_ASK);
    await b.ev(`${buttons}[1].click()`);
    await b.ev(`${buttons}[2].click()`);
    await until(() => taps.length === 2);
    assert.deepEqual(taps, [['q_1', 1], ['q_1', null]]);
    await show(null);
    await until(() => b.ev(`!document.querySelector('.ask-card')`));
  } finally {
    Orchestrator.prototype.answerQuestion = answerQuestion;
  }
});

test('the result of a wish: one card with the orchestrator and in its thread, on a wide and a narrow page', opts, async () => {
  const gate = { at: 1, turn: 1, own: true, into: 'main', to: ['merge', 'push', 'deploy'], always: null, head: 'a1', tree: 'b2', files: 3, add: 57, del: 3, checks: [{ name: 'Tests', ok: true }, { name: 'Lint', ok: true }], look: 'clean' };
  const task = (id, sessionId, x) => ({ id, sessionId, sessionLabel: 'x', machineId: 'local', task: 'Export', source: 'orchestrator', state: 'done', createdAt: 1, endedAt: 2, result: 'The list can be exported as CSV. An empty list gives only the header.', ...x });
  const show = (...tasks) => b.ev(`import('/js/store.js').then((m) => m.set('tasks', ${JSON.stringify(tasks)}))`);
  const card = (cls = '') => `document.querySelector('.result-card${cls}')`;
  const steps = `[...document.querySelectorAll('.result-card .stepper li')].map((li) => li.className.slice(5) + ' ' + li.innerText.trim().replace(/\\s+/g, ' ')).join(', ')`;
  const names = `[...document.querySelectorAll('.result-card .card-acts .btn')].map((x) => x.textContent)`;
  const fits = async (name) => {
    for (const [w, height] of [[390, 844], [1400, 900]]) {
      await b.size(w, height);
      await new Promise((r) => setTimeout(r, 200));
      if (process.env.SHOTS) await b.shot(path.join(process.env.SHOTS, `result-${name}-${w}.png`));
      assert.equal(await b.ev(`document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.result-card, .result-card .btn, .result-card .stepper li')].every((e) => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 1; })`), true, `${name} fits ${w}`);
    }
  };
  await b.go(`${v.url}/#/`);
  await until(() => b.ev(`Boolean(document.querySelector('.composer-input'))`));
  // What a button sends, without a server that knows this made-up task.
  await b.ev(`window.sent = []; window.plainFetch = fetch; window.fetch = (url, o) => o?.method === 'POST' && /threads|tasks/.test(url) ? (sent.push([decodeURIComponent(new URL(url, location).pathname), o.body && JSON.parse(o.body)]), Promise.resolve(new Response('{}', { headers: { 'content-type': 'application/json' } }))) : plainFetch(url, o)`);

  // While Vicar checks it: a row among the agents at work, no card yet.
  await show(task('t_1', one, { gate: { step: 'checks' } }));
  await until(() => b.ev(`document.querySelector('.agent-row .stepper .step-now')?.title === 'Checks: now'`));
  assert.equal(await b.ev(`Boolean(${card()})`), false);

  // Ready: everything on one card, the next step is the button that stands out.
  await show(task('t_1', one, { gate }));
  await until(() => b.ev(`Boolean(${card()})`));
  assert.equal(await b.ev(steps), 'done Work, done Checks, done Look, next Merged');
  assert.match(await b.ev(`${card()}.innerText`), /ready[\s\S]*exported as CSV[\s\S]*files changed: 3 \+57 −3[\s\S]*passed: Tests, Lint/);
  assert.deepEqual(await b.ev(names), ['Merge', 'Push', 'Deploy']);
  await fits('ready');
  await b.ev(`${card()}.querySelector('.btn.primary').click()`);
  assert.deepEqual(await b.ev(`sent.splice(0)`), [[`/api/threads/${one}/land`, { to: 'merge' }]]);

  // Something is open: a failed check with its output, and what the look found.
  await show(task('t_1', one, { gate: { ...gate, checks: [{ name: 'Tests', ok: false, tail: 'expected 3 lines, got 2\n'.repeat(3) }], look: ['src/a/rather/long/path/of/a/project/export.js:12 The last row is lost when the list has exactly 100 entries.'] } }));
  await until(() => b.ev(`document.querySelectorAll('.result-point, .result-out').length === 2`));
  assert.equal(await b.ev(steps), 'done Work, bad ! Checks, bad ! Look, next Merged');
  assert.deepEqual(await b.ev(names), ['Let the agent fix it', 'Merge anyway']);
  await b.ev(`document.querySelector('.result-out summary').click()`);
  await until(() => b.ev(`/got 2/.test(document.querySelector('.result-out[open]')?.innerText)`));
  await fits('open');
  await b.ev(`${card()}.querySelector('.btn.primary').click()`);
  assert.deepEqual((await b.ev(`sent.splice(0)`)).map(([url]) => url), [`/api/threads/${one}/fix`]);

  // The landing asks; and a project whose checks nobody allowed yet.
  const ask = { kind: 'push', head: 'c3', commits: ['c3 Another change'], deploys: ['.github/workflows/deploy.yml'] };
  await show(task('t_1', one, { gate, land: { to: 'push', merged: { into: 'main', commit: 'a1' }, ask, failed: 'push' } }), task('t_2', two, { gate: { ...gate, checks: [], ask: { project: 'shop', commands: ['npm test'], suggested: true } } }));
  await until(() => b.ev(`document.querySelectorAll('.result-ask').length === 2`));
  await fits('asks');
  await b.ev(`[...document.querySelectorAll('.result-ask .btn')].find((x) => x.textContent === 'Push all of it').click()`);
  await b.ev(`[...document.querySelectorAll('.result-ask .btn')].find((x) => x.textContent === 'Allow and run').click()`);
  assert.deepEqual(await b.ev(`sent.splice(0)`), [[`/api/threads/${one}/land`, { to: 'push', commits: 'c3' }], [`/api/threads/${two}/checks`, { commands: ['npm test'] }]]);

  // In the project: one quiet line, until you take it off the list.
  await show(task('t_1', one, { gate, land: { to: 'push', merged: { into: 'main', commit: 'a1' }, pushed: 'origin/main' } }));
  await until(() => b.ev(`Boolean(${card('.over')})`));
  assert.match(await b.ev(`${card()}.innerText`), /in the project[\s\S]*merged into main[\s\S]*pushed to origin\/main/);
  await fits('landed');

  // The same card in the thread, without its title and without a way to it.
  await show(task('t_1', one, { gate }));
  await open(one);
  await until(() => b.ev(`Boolean(document.querySelector('.thread-result .result-card'))`));
  assert.deepEqual(await b.ev(names), ['Merge', 'Push', 'Deploy']);
  await fits('thread');
  await b.ev(`document.querySelector('.thread-result [aria-label="More"]').click()`);
  await until(() => b.ev(`[...document.querySelectorAll('.menu-item, [role^=menuitem]')].some((x) => /Merge and push by itself/.test(x.textContent))`));
  if (process.env.SHOTS) await b.shot(path.join(process.env.SHOTS, 'result-menu.png'));
  await b.ev(`document.body.click()`);
  await b.go('about:blank');
  await b.go(`${v.url}/#/`);
  await until(() => b.ev(`Boolean(document.querySelector('.composer-input')) && !document.querySelector('.result-card')`));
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
  await open(two);
  await until(() => b.ev(`Boolean(${button('Changes')})`));
  await b.ev(`${button('Changes')}.click()`);
  await until(() => b.ev(`document.querySelectorAll('.chg-line.add').length === 1`));
  await b.ev(`document.querySelector('.chg-line.add').click()`);
  await b.focus('.chg-note textarea');
  await b.type('lower case, please');
  await b.ev(`${button('Keep comment')}.click()`);
  // It is still there after a look at something else.
  await b.ev(`location.hash = '#/automations'`);
  await until(() => b.ev(`!document.querySelector('.view.thread')`));
  await open(two);
  await until(() => b.ev(`Boolean(${button('Changes')})`));
  await b.ev(`${button('Changes')}.click()`);
  await until(() => b.ev(`document.querySelector('.chg-line.add + .chg-note')?.textContent.includes('lower case')`));
  if (process.env.SHOT_CHANGES) await b.shot(process.env.SHOT_CHANGES);
  await b.ev(`${button('Send to the agent')}.click()`);
  await until(() => world.got(two).at(-1).includes('lower case'));
  assert.match(world.got(two).at(-1), /1\. shop\.js:2\n {3}> TWO\n {3}lower case, please/);
  await until(() => b.ev(`!document.querySelector('.chg-note') && document.querySelector('.chg-send').hidden`));
  await b.ev(`${button('Commit')}.click()`);
  await b.focus('#chg-msg');
  await b.type('shout');
  await b.ev(`${button('Commit', "document.querySelector('.dialog')")}.click()`);
  await until(() => git('log', '-1', '--format=%s').trim() === 'shout');
  await until(() => b.ev(`document.querySelector('.chg')?.textContent.includes('Nothing changed since')`));
});

test('from a new copy with its setup to a pull request', opts, async () => {
  const at = path.join(dir, 'pr');
  const [shop, server] = [path.join(at, 'shop'), path.join(at, 'server.git')];
  fs.mkdirSync(shop, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', server]);
  const git = (...args) => execFileSync('git', ['-C', shop, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const url = 'https://example.com/me/shop.git';
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Test'], ['config', 'user.email', 'test@example.com'], ['remote', 'add', 'origin', server]]) git(...args);
  fs.writeFileSync(path.join(shop, 'shop.js'), 'one\n');
  fs.writeFileSync(path.join(shop, '.gitignore'), 'made\n');
  fs.writeFileSync(path.join(shop, '.vicar.json'), JSON.stringify({ actions: [{ name: 'Setup', command: 'echo ready > made', onCopy: true }, { name: 'Greet', command: 'echo hello there' }] }));
  git('add', '-A');
  git('commit', '-qm', 'first');
  git('push', '-q', 'origin', 'main');

  await b.ev(`location.hash = '#/new?' + new URLSearchParams({ machine: 'local', cwd: ${JSON.stringify(shop)}, agent: 'claude' })`);
  await click('Own copy');
  await b.focus('.new-thread .composer-input');
  await b.type('write shop.js two');
  await until(() => b.ev(`!document.querySelector('.go').disabled`));
  await b.enter();
  await until(() => b.ev(`document.querySelector('.dialog')?.innerText.includes('echo ready > made')`));
  if (process.env.SHOTS) await b.shot(path.join(process.env.SHOTS, 'setup.png'));
  await click('Allow and start', "document.querySelector('.dialog')");
  await until(() => b.ev(`location.hash.startsWith('#/t/')`));
  await until(async () => (await chat()).includes('You said'));
  const id = decodeURIComponent((await b.ev('location.hash')).slice(4));
  const { cwd } = world.get(id).meta;
  assert.equal(fs.readFileSync(path.join(cwd, 'made'), 'utf8'), 'ready\n');

  // Another command of the project, from the thread's menu.
  await until(() => b.ev(`Boolean(document.querySelector('.chg-card, .chat')) && !document.querySelector('.bar .state')`));
  await until(() => world.get(id).summary().status === 'idle');
  await new Promise((r) => setTimeout(r, 200)); // the header is drawn anew at the end of the turn
  await b.ev(`document.querySelector('.bar [aria-label="More"]').click()`);
  await click('Project commands');
  await until(() => b.ev(`document.querySelectorAll('.act-row').length === 2`));
  if (process.env.SHOTS) await b.shot(path.join(process.env.SHOTS, 'commands.png'));
  // What was answered about deploying, and taking it back.
  await until(() => b.ev(`/make wrong[\\s\\S]*shop\\.example\\.com/.test(document.querySelector('.dialog').innerText)`));
  await click('Forget these answers', "document.querySelector('.dialog')");
  await until(() => b.ev(`!document.querySelector('.dialog').innerText.includes('make wrong')`));
  await b.ev(`document.querySelectorAll('.act-row button')[1].click()`);
  await click('Allow and run', "document.querySelector('.dialog')");
  await until(async () => (await chat()).includes('Greet'));
  await until(() => [...world.get(id).items.values()].some((i) => i.output === 'hello there\n' && i.status === 'done'));

  await click('Changes');
  await click('Commit', "document.querySelector('.chg-bar')");
  await b.focus('#chg-msg');
  await b.type('Say two');
  await click('Commit', "document.querySelector('.dialog')");
  await until(() => b.ev(`document.querySelector('.br-bar')?.innerText.includes('1 commit for main')`));
  await click('Whole branch');
  await until(() => b.ev(`document.querySelector('.chg-line.add')?.textContent === '+two'`));
  if (process.env.SHOTS) await b.shot(path.join(process.env.SHOTS, 'branch.png'));
  await click('Push', "document.querySelector('.br-bar')");
  await click('Push', "document.querySelector('.dialog')");
  const branch = world.get(id).meta.copy.branch;
  await until(() => {
    try {
      return execFileSync('git', ['-C', server, 'log', '-1', '--format=%s', branch], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'Say two';
    } catch {
      return false;
    }
  });
  await until(() => b.ev(`document.querySelector('.br-bar').innerText.includes('· pushed')`));

  // The page of the provider, as the remote names it; nothing is asked there.
  git('remote', 'set-url', 'origin', url);
  world.agents.answer = () => ({ code: 0, stdout: JSON.stringify({ type: 'result', structured_output: { title: 'Shop: say two', body: 'It said one.' } }), stderr: '' });
  try {
    await click('Pull request', "document.querySelector('.br-bar')");
    await until(() => b.ev(`document.querySelector('#pr-title')?.value === 'Say two' || document.querySelector('#pr-title')?.value === 'Shop: say two'`));
    await until(() => b.ev(`document.querySelector('.dialog').innerText.includes('example.com')`));
    if (process.env.SHOTS) await b.shot(path.join(process.env.SHOTS, 'pull.png'));
    await click('Open pull request', "document.querySelector('.dialog')");
    await until(() => b.ev(`document.querySelector('.dialog a.btn')?.href.startsWith('https://example.com/me/shop/compare/main...')`));
  } finally {
    world.agents.answer = null;
  }
  await b.ev(`document.querySelector('.modal-backdrop').click()`);
  await world.host.call('thread.delete', { thread: id.replace('local/', '') });
  assert.deepEqual(b.errors, []);
});

test('the message box: "@" for files and threads, the arrow up, and a long text as a file', opts, async () => {
  const shop = path.join(dir, 'box');
  fs.mkdirSync(path.join(shop, 'src'), { recursive: true });
  fs.writeFileSync(path.join(shop, 'src/login form.js'), '');
  execFileSync('git', ['init', '-q', shop]); // its own: the folder above ignores everything
  const other = await world.thread({ title: 'Payment talk' });
  await world.host.call('thread.send', { thread: other.replace('local/', ''), text: 'cards only' });
  const id = await world.thread({ title: 'Box', cwd: shop });
  await until(() => b.ev(`document.querySelector('.thread-list').innerText.includes('Box')`));
  await open(id);
  await until(() => b.ev(`document.querySelector('.bar-title')?.textContent === 'Box'`));
  const value = () => b.ev(`document.querySelector('${box}').value`);
  const offered = (text) => until(() => b.ev(`!document.querySelector('.slash-menu').hidden && document.querySelector('.slash-menu').innerText.includes(${JSON.stringify(text)})`));
  await b.focus(box);
  await b.type('see @logi');
  await offered('login form.js');
  if (process.env.SHOTS) await b.shot(path.join(process.env.SHOTS, 'mention.png'));
  await b.key('Tab', 9);
  assert.equal(await value(), 'see @"src/login form.js" ');
  await b.type('and @paym');
  await offered('Payment talk');
  await b.enter();
  await until(() => b.ev(`document.querySelector('.composer-dock .att-name')?.textContent === 'payment-talk.md' && !document.querySelector('.att-progress')`));
  await b.enter();
  await until(async () => (await value()) === '');
  await until(() => world.got(id).length === 1);
  const said = world.got(id)[0];
  assert.match(said, /^see @"src\/login form\.js" and “Payment talk” \(attached\)/);
  const file = path.join(shop, /(\.vicar\/attachments\/\S+payment-talk\.md)/.exec(said)[1]);
  assert.match(fs.readFileSync(file, 'utf8'), /## User\n\ncards only[\s\S]*You said: cards only/);

  await b.type('second');
  await b.enter();
  await until(() => world.got(id).length === 2);
  await until(async () => (await value()) === '' && (await b.ev(`document.querySelectorAll('.chat .me').length === 2`)));
  await b.key('ArrowUp', 38);
  assert.equal(await value(), 'second');
  await b.key('ArrowUp', 38);
  assert.match(await value(), /^see @/);
  await b.key('ArrowUp', 38);
  assert.match(await value(), /^see @/, 'the first one stays');
  await b.key('ArrowDown', 40);
  await b.key('ArrowDown', 40);
  assert.equal(await value(), '');

  const paste = (n) => b.ev(`(() => { const d = new DataTransfer(); d.setData('text/plain', 'x'.repeat(${n})); return document.querySelector('${box}').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); })()`);
  assert.equal(await paste(500), true, 'a short text goes in as always');
  assert.equal(await paste(30_000), false);
  await until(() => b.ev(`document.querySelector('.composer-dock .att-name')?.textContent === 'pasted-text.txt'`));
  await click('Put it in the message');
  await until(async () => (await value()).length === 30_000);
  assert.equal(await b.ev(`document.querySelectorAll('.composer-dock .att-chip').length`), 0);
  await b.ev(`(() => { const i = document.querySelector('${box}'); i.value = ''; i.dispatchEvent(new Event('input')); })()`);
  for (const t of [id, other]) await world.host.call('thread.delete', { thread: t.replace('local/', '') });
  assert.deepEqual(b.errors, []);
});

test('the history shows what was done, and the forms for chains, copies and machines open', opts, async () => {
  const { History } = await import('../src/orchestrator/history.js');
  const { paths } = await import('../src/config.js');
  new History(paths.historyDir).task({ id: 't_1', state: 'done', createdAt: Date.now(), sessionLabel: 'claude' }, { text: 'polish the checkout', cwd: dir });
  await b.ev(`location.hash = '#/history'`);
  await until(() => b.ev(`[...document.querySelectorAll('.hist')].some((x) => x.textContent.includes('polish the checkout'))`));
  // A click on its day in the chart shows only that day, a second one all again.
  await until(() => b.ev(`Boolean(document.querySelector('.hist-chart .col:not(:disabled)'))`));
  await b.ev(`document.querySelector('.hist-chart .col:not(:disabled)').click()`);
  await until(() => b.ev(`!document.querySelector('.hist-only').hidden && document.querySelectorAll('.hist-chart .col.on').length === 1`));
  await b.ev(`document.querySelector('.hist-only button').click()`);
  await until(() => b.ev(`document.querySelector('.hist-only').hidden && document.querySelectorAll('.hist').length === 1`));
  await b.focus('.hist-bar input');
  await b.type('no such words');
  await until(() => b.ev(`document.querySelector('.hist-list').textContent.includes('Nothing found')`));
  if (process.env.SHOT_HISTORY) {
    await b.ev(`(() => { const i = document.querySelector('.hist-bar input'); i.value = ''; i.dispatchEvent(new Event('input')); })()`);
    await until(() => b.ev(`Boolean(document.querySelector('.hist'))`));
    await b.shot(process.env.SHOT_HISTORY);
  }
  await world.host.call('thread.send', { thread: one.replace('local/', ''), text: 'hold' });
  await until(() => b.ev(`import('/js/store.js').then(({ findThread }) => findThread(${JSON.stringify(one)}).status === 'working')`));
  await b.ev(`import('/js/views/automations.js').then((m) => m.askChain())`);
  await until(() => b.ev(`document.querySelector('#ch-wait')?.value === ${JSON.stringify(`done ${one}`)}`));
  await b.ev(`(() => { const w = document.querySelector('#ch-who'); w.value = ${JSON.stringify(two)}; w.dispatchEvent(new Event('change')); })()`);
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

test('Settings → Voice: the second pass can be turned off, then its model can be deleted', opts, async () => {
  await b.ev(`import('/js/views/settings.js').then((m) => m.openSettings('voice'))`);
  const toggle = `document.querySelector('#vo-second')`;
  // Nothing is downloaded in tests: the page is told so instead.
  const told = (second) => b.ev(`import('/js/store.js').then(({ state, set }) => set('voice', { ...state.voice, stt: { ...state.voice.stt, available: true, second: { ...state.voice.stt.second, ...${JSON.stringify(second)} } } }))`);
  await told({ install: { done: 2e8, total: 671607441 } });
  await until(() => b.ev(`${toggle}?.checked && document.body.innerText.includes('Downloading Parakeet… 200 of 672 MB')`));
  if (process.env.SHOT_VOICE) await b.shot(process.env.SHOT_VOICE);
  await b.ev(`${toggle}.click()`);
  await until(() => b.ev(`import('/js/store.js').then(({ state }) => state.settings.voice.stt.secondPass === false)`));
  await told({ install: null, installed: true });
  await until(() => b.ev(`!${toggle}.checked && Boolean(document.querySelector('.set-files button[aria-label="Delete: Correction (Parakeet)"]'))`));
  // What depends on a choice shows at once, though the select still has the focus, and what is open stays open.
  await b.ev(`document.querySelector('.set-more').open = true`);
  const pick = (id, value) => b.ev(`(() => { const s = document.querySelector('#${id}'); s.focus(); s.value = '${value}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await pick('vo-out', 'off');
  await until(() => b.ev(`!document.querySelector('#vo-voice') && document.activeElement.id === 'vo-out' && document.querySelector('.set-more').open`));
  await pick('vo-out', 'server');
  await until(() => b.ev(`Boolean(document.querySelector('#vo-voice'))`));
  // German: the voices of both models to pick from. Only the page is told, so nothing is fetched.
  await b.ev(`import('/js/store.js').then(({ state, set }) => {
    const { voice } = state.settings;
    set('settings', { ...state.settings, voice: { ...voice, tts: { ...voice.tts, language: 'de' } } });
    set('voice', { ...state.voice, tts: { ...state.voice.tts, german: { ...state.voice.tts.german, installed: true } } });
  })`);
  await until(() => b.ev(`document.querySelector('optgroup[label="Pocket TTS"]')?.children.length === 5 && document.querySelectorAll('optgroup[label^="Supertonic"] option').length === 10`));
  assert.equal(await b.ev(`document.querySelector('optgroup[label="Pocket TTS"]').parentElement.value`), 'F1');
  if (process.env.SHOT_GERMAN) {
    await b.ev(`document.querySelector('optgroup[label="Pocket TTS"]').scrollIntoView({ block: 'center' })`);
    await b.shot(process.env.SHOT_GERMAN);
  }
  await b.ev(`document.querySelector('.modal-backdrop').click()`);
  assert.deepEqual(b.errors, []);
});

test('Settings → Orchestrator: the model field and the status follow the chosen agent', opts, async () => {
  const { infos } = world.agents;
  const claude = infos.find((i) => i.id === 'claude');
  const own = claude.models;
  claude.models = [{ id: '', label: 'Default' }, { id: 'opus', label: 'Opus' }];
  infos.push({ ...claude, id: 'agy', label: 'Antigravity', models: [{ id: '', label: 'Default' }, { id: 'gemini-x', label: 'Gemini X' }] });
  const store = (code) => b.ev(`import('/js/store.js').then(({ state, set, agentsOf }) => { ${code} })`);
  const says = (patch) => store(`set('orchestrator', { ...state.orchestrator, brainStarting: false, brainError: null, ...${JSON.stringify(patch)} })`);
  const old = { brain: 'Claude Code on here', brainKind: 'claude', brainSession: 'local/t1' };
  const field = () => b.ev(`(() => { const s = document.querySelector('#or-model'); return s && [document.querySelector('label[for=or-model]').textContent, ...[...s.options].map((x) => x.textContent)].join('|'); })()`);
  const status = (text) => until(() => b.ev(`document.querySelector('.modal-content .callout[role=status]')?.textContent === ${JSON.stringify(text)}`));
  const pick = (id, value) => b.ev(`(() => { const s = document.querySelector('#${id}'); s.focus(); s.value = '${value}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  try {
    await store(`return agentsOf('local', { refresh: true }).then(() => null)`);
    await says(old);
    await b.ev(`import('/js/views/settings.js').then((m) => m.openSettings('orchestrator'))`);
    await status('Running: Claude Code on here.');
    await until(async () => (await field()) === 'Model for Claude Code|Default|Opus');

    // The select keeps the focus; label and list follow all the same, and what still runs is no longer called right.
    await pick('or-agent', 'agy');
    await until(async () => (await field()) === 'Model for Antigravity|Default|Gemini X');
    assert.equal(await b.ev(`document.activeElement.id`), 'or-agent');
    await status('Your choice is not applied yet. Still running: Claude Code on here.');
    if (process.env.SHOT_ORCHESTRATOR) await b.shot(process.env.SHOT_ORCHESTRATOR);
    await says({ ...old, brainStarting: true });
    await status('Starting Antigravity…');
    await says({ brain: null, brainKind: null, brainSession: null, brainError: 'It is signed out.' });
    await status('Antigravity is not running, and no other agent takes its place: It is signed out.');
    await says({ brain: 'Antigravity on here', brainKind: 'agy', brainSession: 'local/t2' });
    await status('Running: Antigravity on here.');

    // The model is kept for that agent only.
    await pick('or-model', 'gemini-x');
    await until(() => store(`return state.settings.orchestrator.models.agy === 'gemini-x'`));
    assert.equal(await store(`return state.settings.orchestrator.models.claude ?? ''`), '');

    // And back.
    await pick('or-agent', 'claude');
    await until(async () => (await field()) === 'Model for Claude Code|Default|Opus');
    assert.deepEqual(b.errors, []);
  } finally {
    claude.models = own;
    infos.splice(infos.findIndex((i) => i.id === 'agy'), 1);
    await b.ev(`document.querySelector('.modal-backdrop')?.click()`);
    await store(`set('orchestrator', { ...state.orchestrator, brain: null, brainKind: null, brainSession: null, brainError: null, brainStarting: false }); return agentsOf('local', { refresh: true }).then(() => null)`);
  }
});

test('after a restart you sign in again, and what did not get through is in the message box', opts, async () => {
  await b.ev(`location.hash = '#/'`);
  await b.focus('.composer-dock .composer-input');
  const port = new URL(v.url).port;
  await v.stop();
  await until(() => b.ev(`!document.querySelector('.sidebar .conn').hidden`));
  await b.type('deploy the shop');
  await b.enter();
  process.env.VICAR_PORT = port;
  v = await startVicar(world);
  await until(() => b.ev(`Boolean(document.querySelector('.auth input[name=password]'))`), 15_000);
  await signIn();
  await until(() => b.ev(`document.querySelector('.composer-dock .composer-input')?.value === 'deploy the shop'`));
  assert.deepEqual(b.errors, []);
});

test('"/" offers the agent’s commands with what they do, in a thread and before there is one', opts, async () => {
  world.agents.offers = [
    { name: 'compact', note: 'Free up context by summarizing the conversation so far', hint: '<optional custom summarization instructions>' },
    { name: 'code-review', note: 'Review the current diff for correctness bugs and cleanups, with a very long description that has to be cut off somewhere on a narrow page', hint: '[low|medium|high] [--fix] [--comment] [<pr#|branch|path>]' },
    { name: 'simplify', note: 'Clean up the changed code', skill: true, dollar: true },
    ...Array.from({ length: 20 }, (_, i) => ({ name: `custom:task-${i}`, note: 'One of your own' })),
  ];
  const id = await world.thread({ title: 'Commands' });
  await until(() => b.ev(`document.body.innerText.includes('Commands')`));
  await open(id);
  await until(() => b.ev(`document.querySelector('.bar-title')?.textContent === 'Commands'`));
  const menu = '.slash-menu';
  const labels = () => b.ev(`document.querySelector('${menu}').hidden ? [] : [...document.querySelectorAll('${menu} .mono')].map((x) => x.textContent)`);
  const value = () => b.ev(`document.querySelector('${box}').value`);
  const empty = () => b.ev(`(() => { const i = document.querySelector('${box}'); i.value = ''; i.dispatchEvent(new Event('input')); })()`);
  const inside = () => b.ev(`(() => { const m = document.querySelector('${menu}'), r = m.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && m.scrollWidth <= m.clientWidth && document.documentElement.scrollWidth <= innerWidth; })()`);
  const shot = async (name) => process.env.SHOTS && (await new Promise((r) => setTimeout(r, 500)), await b.shot(path.join(process.env.SHOTS, `${name}.png`)));

  await b.focus(box);
  await b.type('/');
  await until(async () => (await labels()).length === 28);
  assert.equal(await inside(), true);
  await shot('slash-wide');
  // The one the keys are on is always in sight.
  await b.key('ArrowUp', 38);
  assert.equal(await b.ev(`(() => { const m = document.querySelector('${menu}').getBoundingClientRect(), a = document.querySelector('${menu} .at').getBoundingClientRect(); return a.top >= m.top && a.bottom <= m.bottom; })()`), true);
  await b.type('comp');
  await until(async () => (await labels())[0] === '/compact');
  await b.enter();
  assert.equal(await value(), '/compact ');
  await b.type('keep the names');
  await b.enter();
  await until(() => world.got(id).includes('/compact keep the names'));
  await until(async () => (await value()) === '');

  // A skill in the middle of a message, for agents that know "$".
  await b.type('please $sim');
  await until(async () => (await labels())[0] === '$simplify');
  await b.key('Tab', 9);
  assert.equal(await value(), 'please $simplify ');
  await empty();

  // "/plan" may have something behind it; alone it is the switch below the box.
  await b.type('/pla');
  await until(async () => (await labels())[0] === '/plan');
  await b.key('Tab', 9);
  assert.equal(await value(), '/plan ');
  await b.enter();
  await until(() => world.get(id).meta.plan === true);
  assert.equal(world.got(id).length, 1);

  // What the page has a menu for opens it; a new start says so in the chat.
  await b.type('/model');
  await until(async () => (await labels())[0] === '/model');
  await b.enter();
  await until(() => b.ev(`Boolean(document.querySelector('.model-menu'))`));
  assert.equal(await value(), '');
  await b.ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await b.focus(box);
  await b.type('/clear');
  await until(async () => (await labels())[0] === '/clear');
  await b.enter();
  await until(async () => (await chat()).includes('Context cleared'));
  await until(async () => (await value()) === '');

  await b.size(390, 844);
  await b.focus(box);
  await b.type('/');
  await until(async () => (await labels()).length === 28);
  assert.equal(await inside(), true);
  await shot('slash-narrow');
  await b.ev(`[...document.querySelectorAll('${menu} .menu-item')].find((x) => x.textContent.includes('/code-review')).click()`);
  assert.equal(await value(), '/code-review ');
  assert.equal(await b.ev(`document.activeElement === document.querySelector('${box}')`), true, 'the keyboard stays');
  await empty();

  const cwd = world.get(id).meta.cwd;
  await b.ev(`location.hash = '#/new?' + new URLSearchParams({ machine: 'local', cwd: ${JSON.stringify(cwd)}, agent: 'claude' })`);
  await b.focus('.new-thread .composer-input');
  await b.type('/');
  await until(async () => (await labels()).length === 26);
  assert.equal(await inside(), true);
  await shot('slash-new-narrow');
  await b.ev(`(() => { const i = document.querySelector('.new-thread .composer-input'); i.value = ''; i.dispatchEvent(new Event('input')); })()`);
  await b.size(1400, 900);
  world.agents.offers = [];
  await world.host.call('thread.delete', { thread: id.replace('local/', '') });
  assert.deepEqual(b.errors, []);
});

test('Memory: a piece of the bar leads to its entry, the map opens notes, also ones not written yet', opts, async () => {
  await v.signIn();
  const { body: rule } = await v.api('POST', '/api/memory', { kind: 'rule', text: 'Use pnpm in the shop.' });
  await v.api('PUT', '/api/notes/Backup', { text: 'See [[Network]].' });
  await b.ev(`location.hash = '#/memory'`);
  await until(() => b.ev(`document.querySelector('.v-part')?.getAttribute('aria-label')?.startsWith('Use pnpm')`));
  await b.ev(`document.querySelector('.v-part').click()`);
  await until(() => b.ev(`document.querySelector('.mem-item.found')?.dataset.id === ${JSON.stringify(rule.id)}`));

  // What is typed stays when the server has news.
  await b.focus('.mem-add input');
  await b.type('Half a');
  await v.api('POST', '/api/memory', { kind: 'fact', text: 'The staging server is stage-2.' });
  await until(() => b.ev(`document.querySelectorAll('.mem .mem-item').length === 2`));
  await b.type(' sentence');
  assert.equal(await b.ev(`document.querySelector('.mem-add input').value`), 'Half a sentence');

  // An entry shows the title Vicar sees; it can be given one, or be marked to be shown in full.
  const { body: long } = await v.api('POST', '/api/memory', { kind: 'rule', text: 'Start the tests of the shop with vitest and keep its snapshots in the folder next to each component.', full: false });
  const row = `document.querySelector('[data-id="${long.id}"]')`;
  await until(() => b.ev(`${row}?.textContent.includes('Title: Start the tests of the shop')`));
  const edit = async (change) => {
    await b.ev(`${row}.querySelector('[aria-label="Edit"]').click()`);
    await b.ev(`{ const d = document.querySelector('.modal-backdrop .dialog'); ${change}; d.requestSubmit(); }`);
    await until(() => b.ev(`!document.querySelector('.modal-backdrop')`));
  };
  await edit(`d.querySelector('input.input').value = 'Shop: tests'`);
  await until(() => b.ev(`${row}?.textContent.includes('Title: Shop: tests')`));
  await edit(`d.querySelector('[type=checkbox]').click()`);
  await until(() => b.ev(`!${row}?.textContent.includes('Title:')`));
  const saved = (await v.api('GET', '/api/memory')).body.items.find((i) => i.id === long.id);
  assert.deepEqual([saved.title, saved.full, saved.inFull], ['Shop: tests', true, true]);

  await b.ev(`location.hash = '#/memory/brain'`);
  await until(() => b.ev(`document.querySelectorAll('.v-node').length === 2`));
  await b.ev(`document.querySelector('.v-node.missing').dispatchEvent(new MouseEvent('click'))`);
  await until(() => b.ev(`document.querySelector('.dialog input')?.value === 'Network'`));
  await b.ev(`document.querySelector('.modal-backdrop').remove()`);
  assert.deepEqual(b.errors, []);
});

test('Souffleur: the workshop counts what goes in, a version is picked from the row', opts, async () => {
  await b.ev(`location.hash = '#/souffleur'`);
  await b.focus('.sf-input');
  await b.type('make the search faster');
  await until(() => b.ev(`document.querySelector('.v-step b')?.textContent === '4'`));
  await b.ev(`location.hash = '#/souffleur/p/p_1'`);
  await until(() => b.ev(`document.querySelectorAll('.v-version').length === 2`));
  await b.ev(`document.querySelector('.v-version').click()`);
  await until(() => b.ev(`document.querySelector('.v-version').getAttribute('aria-pressed') === 'true' && document.querySelector('.sf-text').textContent === 'one'`));
  assert.deepEqual(b.errors, []);
});

test('Settings → Phone app: get the app, pair a phone, and what a paired one is told', opts, async () => {
  const shot = async (name) => process.env.SHOTS && b.shot(path.join(process.env.SHOTS, `${name}.png`));
  const call = (method, url, body) => b.ev(`fetch('${url}', { method: '${method}', headers: { 'content-type': 'application/json' }, body: ${body ? `JSON.stringify(${JSON.stringify(body)})` : 'undefined'} }).then((r) => r.json())`);
  const { code } = await call('POST', '/api/devices/pairing', {});
  const { device } = await call('POST', '/api/devices/pair', { code, name: 'Pixel 9', platform: 'android' });
  await click('Settings');
  await click('Phone app', "document.querySelector('.modal')");
  await until(() => b.ev(`Boolean(document.querySelector('.device-row'))`));
  await shot('phone-tab');
  await b.size(412, 850);
  await shot('phone-tab-narrow');
  await b.ev(`document.querySelector('.device-row').scrollIntoView()`);
  await shot('phone-tab-narrow-device');
  await b.size(1400, 900);
  await call('DELETE', `/api/devices/${device.id}`);
  await until(() => b.ev(`!document.querySelector('.device-row')`));
  await b.ev(`document.querySelector('.modal-head .icon-btn').click()`);
  assert.deepEqual(b.errors, []);
});

test('the Android app offers its update in the sidebar and the settings', opts, async () => {
  const shot = async (name) => process.env.SHOTS && b.shot(path.join(process.env.SHOTS, `${name}.png`));
  const panel = () => b.ev(`document.querySelector('.phone-update')?.innerText ?? ''`);
  const link = () => b.ev(`document.querySelector('.phone-update a.btn.primary')?.getAttribute('href') ?? null`);
  const info = { android: true, size: 25e6, version: { name: '1.3.0', code: 8, sha256: '' }, addresses: ['https://192.168.0.10:3077'] };
  const openAs = async (app) => {
    const script = await b.inject(`
      Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 (Linux; Android 16) ${app}' });
      const real = window.fetch;
      window.fetch = (url, o) => (String(url).endsWith('/api/app') ? Promise.resolve(Response.json(${JSON.stringify(info)})) : real(url, o));
    `);
    await b.go('about:blank');
    await b.go(v.url);
    await until(() => b.ev(`Boolean(document.querySelector('.side-page'))`), 15_000);
    return script;
  };
  await b.size(412, 850);
  try {
    // An app that knows nothing of this yet: the download in the phone's browser, at Vicar's own address.
    let script = await openAs('VicarApp/1.0 (android)');
    await until(() => b.ev(`Boolean(document.querySelector('.side-update'))`));
    await b.ev(`document.querySelector('.side-update').click()`);
    await until(async () => (await panel()).includes('Version 1.3.0 is available'));
    assert.match(await panel(), /by hand once/);
    // Its tab is in view, next to others.
    assert.ok(await b.ev(`(() => { const n = document.querySelector('.modal-nav').getBoundingClientRect(), a = document.querySelector('.modal-nav .active').getBoundingClientRect(); return a.left >= n.left && a.right <= n.right && a.width < n.width / 2; })()`));
    assert.equal(await link(), 'https://192.168.0.10:3077/api/app/android.apk');
    await shot('phone-update-old-app');
    await b.uninject(script);

    script = await openAs('VicarApp/1.2.9+7 (android)');
    await until(() => b.ev(`Boolean(document.querySelector('.side-update'))`));
    await b.ev(`document.querySelector('.side-update').click()`);
    await until(async () => (await panel()).includes('Installed: version 1.2.9'));
    assert.equal(await link(), 'vicar-app://update');
    await shot('phone-update');
    await b.uninject(script);

    script = await openAs('VicarApp/1.3.0+8 (android)');
    await click('Settings');
    await click('Phone app', "document.querySelector('.modal')");
    await until(async () => (await panel()).includes('The app is up to date.'));
    assert.equal(await link(), null);
    assert.equal(await b.ev(`document.querySelector('.side-update')`), null);
    await shot('phone-up-to-date');
    await b.uninject(script);
  } finally {
    await b.size(1400, 900);
  }
  assert.deepEqual(b.errors, []);
});

test('a browser gets the installer in the settings, and no word of an update', opts, async () => {
  const real = await b.inject(`
    const real = window.fetch;
    window.fetch = (url, o) => (String(url).endsWith('/api/app/desktop') ? Promise.resolve(Response.json({ arch: 'x86_64', version: { name: '0.4.0', size: 1, sha256: '' }, secure: true, installer: 'vicar-desktop-0.4.0.sh' })) : real(url, o));
  `);
  await b.go('about:blank');
  await b.go(v.url);
  await until(() => b.ev(`Boolean(document.querySelector('.thread-list .thread-row'))`), 15_000);
  await click('Settings');
  await click('Desktop app', "document.querySelector('.modal')");
  await until(async () => (await b.ev(`document.querySelector('.modal').innerText`)).includes('sh ~/Downloads/vicar-desktop-0.4.0.sh'));
  if (process.env.SHOTS) await b.shot(path.join(process.env.SHOTS, 'desktop-install.png'));
  assert.equal(await b.ev(`document.querySelector('.side-update')`), null);
  await b.uninject(real);
  assert.deepEqual(b.errors, []);
});

// The last ones: from here on the page takes this browser for the desktop app.
test('the desktop app offers its update, and says when it failed', opts, async () => {
  const shot = async (name) => process.env.SHOTS && b.shot(path.join(process.env.SHOTS, `${name}.png`));
  const text = (sel) => b.ev(`document.querySelector('${sel}')?.innerText ?? ''`);
  await b.inject(`
    window.newest = '0.3.1';
    window.updates = 0;
    window.vicarDesktop = { version: '0.3.0', update: () => window.updates++ };
    const real = window.fetch;
    window.fetch = (url, o) => (String(url).endsWith('/api/app/desktop') ? Promise.resolve(Response.json({ arch: 'x86_64', version: { name: window.newest, size: 1, sha256: '' }, secure: true, installer: 'vicar-desktop-' + window.newest + '.sh' })) : real(url, o));
  `);
  await b.go(v.url);
  await until(() => b.ev(`Boolean(window.vicarDesktop && document.querySelector('.side-update'))`), 15_000);
  assert.match(await text('.side-update'), /Update available\s*0\.3\.1/);
  await b.ev(`document.querySelector('.side-update').click()`);
  await until(async () => (await text('.modal')).includes('Version 0.3.1 is available'));
  assert.match(await text('.modal'), /Installed: version 0\.3\.0/);
  await shot('desktop-update');
  await click('Update and restart', "document.querySelector('.modal')");
  await until(async () => (await text('.modal')).includes('Updating…'));
  assert.equal(await b.ev('window.updates'), 1);
  await shot('desktop-updating');

  await b.ev(`window.vicarDesktop.onfailed('no space left')`);
  await until(async () => (await text('.modal .callout.bad')) === 'The update failed: no space left');
  assert.match(await text('.modal'), /sh ~\/Downloads\/vicar-desktop-0\.3\.1\.sh/, 'the other way to get it');
  assert.equal(await b.ev(`document.querySelector('.modal a.primary')?.getAttribute('href')`), '/api/app/desktop/installer');
  await shot('desktop-update-failed');

  await b.ev(`window.newest = '0.3.0'`);
  await click('Check for updates', "document.querySelector('.modal')");
  await until(async () => (await text('.modal')).includes('Vicar is up to date.'));
  assert.equal(await b.ev(`document.querySelector('.side-update')`), null);
  await shot('desktop-up-to-date');
  assert.deepEqual(b.errors, []);
});

test('the desktop app stays signed in when Vicar forgets its session, until its PC is removed', opts, async () => {
  // What the app does (session.rs), with the token where this test finds it.
  await b.inject(`
    const ask = (path, headers) => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"name":"my-pc"}' });
    window.vicarDesktop = {
      version: '0.4.0',
      pair: async () => localStorage.setItem('test-token', (await (await ask('/api/desktop/pair', {})).json()).token),
      signIn: async () => window.vicarDesktop.onsignin((await ask('/api/desktop/session', { authorization: 'Bearer ' + localStorage.getItem('test-token') })).ok),
    };
  `);
  await b.go('about:blank');
  await b.go(v.url);
  await until(() => b.ev(`Boolean(localStorage.getItem('test-token'))`), 15_000);
  const signedIn = () => b.ev(`fetch('/api/status').then((r) => r.json()).then((s) => s.desktop === true)`);
  await until(signedIn);

  // Vicar restarts, at the same address, and knows no session any more.
  const token = await b.ev(`localStorage.getItem('test-token')`);
  await b.ev(`document.title = 'before'`);
  process.env.VICAR_PORT = new URL(v.url).port;
  await v.stop();
  v = await startVicar(world);
  await until(async () => (await b.ev('document.title')) !== 'before' && (await b.ev(`Boolean(document.querySelector('.thread-list .thread-row'))`)), 15_000);
  assert.equal(await b.ev(`document.querySelector('.auth input')`), null, 'no password asked');
  assert.equal(await signedIn(), true);
  assert.equal(await b.ev(`localStorage.getItem('test-token')`), token, 'the same token');

  // It signed in by its token, so signing everyone out asks for the password.
  await click('Settings');
  await click('Security', "document.querySelector('.modal')");
  await click('Sign out everywhere', "document.querySelector('.modal')");
  await click('Sign out everywhere', "document.querySelector('.dialog')");
  await b.focus('#pw-again');
  assert.equal(await b.ev(`localStorage.getItem('test-token')`), token, 'nothing happened yet');
  await b.type(PASSWORD);
  await b.enter();
  await until(async () => (await b.ev(`localStorage.getItem('test-token')`)) !== token, 10_000);
  await until(signedIn);
  // The page was cut off for a moment and does not know its new entry before it is back.
  await b.go('about:blank');
  await b.go(v.url);
  await until(() => b.ev(`Boolean(document.querySelector('.thread-list .thread-row'))`), 15_000);
  await click('Settings');
  await click('Desktop app', "document.querySelector('.modal')");
  await until(async () => (await b.ev(`document.querySelector('.modal').innerText`)).includes('my-pc'));
  if (process.env.SHOTS) await b.shot(path.join(process.env.SHOTS, 'desktop-pcs.png'));
  await b.ev(`document.querySelector('.modal [aria-label="Remove my-pc"]').click()`);
  await click('Remove', "document.querySelector('.dialog')");
  await until(() => b.ev(`Boolean(document.querySelector('.auth input[name=password]'))`), 15_000);
  assert.deepEqual(b.errors, []);
});
