// The Souffleur: rules, notes, prompt library, learning, and what the
// orchestrator's tasks go through. `claude` is a small script here that
// answers what the test tells it to.

import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fakeHerdr, tempDir } from './helpers.js';

const dir = tempDir();
const bin = path.join(dir, 'bin');
fs.mkdirSync(bin);
process.env.VICAR_DATA_DIR = path.join(dir, 'data');
process.env.VICAR_HERDR_SOCKET = path.join(dir, 'herdr.sock');
process.env.PATH = `${bin}:${process.env.PATH}`;

const claudeFile = path.join(bin, 'claude');
const callsFile = path.join(dir, 'calls.jsonl');
const planFile = path.join(dir, 'plan.json');
fs.writeFileSync(
  claudeFile,
  `#!${process.execPath}
const fs = require('node:fs');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ argv: process.argv.slice(2), input }) + '\\n');
const plan = JSON.parse(fs.readFileSync(${JSON.stringify(planFile)}, 'utf8'));
setTimeout(() => {
  if (plan.stdout !== undefined) { process.stdout.write(plan.stdout); process.exit(plan.code ?? 0); }
  const answer = { prompt: 'IMPROVED: ' + (input.raw_prompt ?? input.current_prompt), rules: input.rules?.map((r) => ({ id: r.id, applied: r.id === 'style', why: 'because' })), notes_used: input.notes?.map((n) => n.id), learned_used: input.learned?.map((l) => l.id), title: 'A title', assumptions: ['a'], questions: ['q?'], stages: [], ...plan.answer };
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, structured_output: answer }));
}, plan.delay ?? 0);
`,
  { mode: 0o755 },
);
const plan = (p = {}) => fs.writeFileSync(planFile, JSON.stringify(p));
const calls = () => (fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

const { Settings } = await import('../src/config.js');
const { Fleet } = await import('../src/herdr/fleet.js');
const { Tasks } = await import('../src/orchestrator/tasks.js');
const { ToolRunner } = await import('../src/orchestrator/tools.js');
const { LocalHost } = await import('../src/orchestrator/hosts.js');
const { Souffleur } = await import('../src/souffleur/souffleur.js');
const { SouffleurStore, parseNotes } = await import('../src/souffleur/store.js');
const { claudeEngine } = await import('../src/souffleur/engine.js');
const { CATALOG, classify, keyDetails, ruleReport, selectRules, takeOut, taskProblem, assemble } = await import('../src/souffleur/rules.js');

const agent = (pane, kind) => ({ pane_id: pane, tab_id: 't1', workspace_id: 'w1', agent: kind, agent_status: 'idle', cwd: '/srv/shop', foreground_cwd: '/srv/shop' });
const prompts = [];
let promptFails = null;
const herdr = await fakeHerdr(process.env.VICAR_HERDR_SOCKET, {
  ping: () => ({ type: 'pong', version: '0.9.0', protocol: 1 }),
  'session.snapshot': () => ({
    snapshot: {
      workspaces: [{ workspace_id: 'w1', label: 'shop' }],
      tabs: [{ tab_id: 't1', workspace_id: 'w1' }],
      panes: ['w1:p1', 'w1:p2'].map((p) => ({ pane_id: p, tab_id: 't1', workspace_id: 'w1', cwd: '/srv/shop' })),
      agents: [agent('w1:p1', 'claude'), agent('w1:p2', 'codex')],
    },
  }),
  'agent.list': () => ({ agents: [] }),
  'agent.prompt': (p) => {
    if (promptFails) throw promptFails;
    prompts.push(p);
    return { type: 'agent_prompted' };
  },
  'pane.read': () => ({ read: { text: '' } }),
  'agent.read': () => ({ read: { text: '' } }),
});

const settings = new Settings();
const fleet = new Fleet({ vault: { unlocked: false, on() {} } });
fleet.start();
for (let i = 0; i < 100 && fleet.sessions().length < 2; i++) await sleep(30);
let n = 0;
function setup() {
  const store = new SouffleurStore(path.join(dir, `s${n++}`));
  const souffleur = new Souffleur({ settings, store, engine: claudeEngine({ host: () => new LocalHost(), model: () => settings.get().souffleur.model }) });
  const tools = new ToolRunner({ fleet, settings, souffleur, tasks: new Tasks(path.join(dir, `t${n}.json`)), confirm: async () => true });
  return { store, souffleur, tools, send: (text, hooks, session = 'local/w1:p1') => tools.run('send_prompt', { session, text }, hooks) };
}
const TASK = 'fix the failing auth test in the backend repo and report back when done.';

beforeEach(() => {
  plan();
  prompts.length = 0;
  promptFails = null;
  fs.rmSync(callsFile, { force: true });
  settings.update({ souffleur: { orchestrator: true, timeoutSeconds: 25 } });
});
after(() => {
  fleet.stopAll();
  herdr.close?.();
});

// --- rules ----------------------------------------------------------------------------

test('the catalog is complete and split by kind of prompt', () => {
  assert.equal(new Set(CATALOG.rules.map((r) => r.id)).size, CATALOG.rules.length);
  for (const r of CATALOG.rules) {
    assert.ok(r.title.en && r.title.de && /^https:\/\/(platform|code)\.claude\.com\/docs\//.test(r.source), r.id);
    assert.ok(['model', 'general', 'claude-code'].includes(r.basis), r.id);
    // Whatever can be left out without asking the model says why.
    if (Object.values(r.modes).includes('never') || r.targets) assert.ok(r.skipNote?.en && r.skipNote?.de, r.id);
    if (Object.values(r.modes).includes('consider')) assert.ok((r.text || r.do) && r.when && r.skip, r.id);
  }
  // What the guide means for applications on the API, not for Claude Code.
  const api = ['research', 'progress', 'slow', 'blocks', 'checkins'];
  const never = ['effort', 'cache', 'compaction', 'systemlast', 'refusal'];
  const skipped = (o) => {
    const s = selectRules(o);
    assert.equal(s.consider.length + s.skipped.length, CATALOG.rules.length);
    return s.skipped.map((r) => r.id).sort();
  };
  assert.deepEqual(skipped({ mode: 'manual' }), [...never].sort());
  assert.deepEqual(skipped({ mode: 'task' }), [...never, ...api, 'clear'].sort());
  assert.deepEqual(skipped({ mode: 'manual', target: 'coding' }), [...never, ...api, 'detail'].sort());
  assert.deepEqual(skipped({ mode: 'manual', target: 'system' }), [...never, 'check'].sort());
});

test('each kind of content gets its own tag, word for word and only once', () => {
  const text = (id) => CATALOG.rules.find((r) => r.id === id).text;
  const on = (...list) => list.map((id) => ({ id, applied: true }));
  const note = { title: 'Shop', text: 'costs $& and $1' };
  assert.equal(assemble('Do it.', [], [{ id: 'visual', applied: false }]), 'Do it.');
  const one = assemble('Do it.', [], on('checkins'));
  assert.equal(one, `<task>\nDo it.\n</task>\n\n<instructions>\n${text('checkins')}\n</instructions>`);
  assert.equal(assemble(one, [], on('checkins')), one);
  // A revision: new parts go into the tags that are there.
  const two = assemble(one, [note], on('checkins', 'limit'));
  assert.equal(two, `<context>\nShop:\ncosts $& and $1\n</context>\n\n<task>\nDo it.\n</task>\n\n<instructions>\n${text('checkins')}\n\n${text('limit')}\n</instructions>`);
  const three = assemble(two, [{ title: 'B', text: 'second' }], on('limit'));
  assert.equal(three.match(/<context>/g).length, 1);
  assert.ok(three.startsWith('<context>\nB:\nsecond\n\nShop:'));
  // Prompts saved before the tags existed.
  assert.equal(assemble('<context>\nA:\nx\n</context>\n\nDo it.', [], on('visual')), `<context>\nA:\nx\n</context>\n\n<task>\nDo it.\n</task>\n\n<instructions>\n${text('visual')}\n</instructions>`);
  assert.equal(assemble('You grade.', [], on('limit'), 'system'), `You grade.\n\n<instructions>\n${text('limit')}\n</instructions>`);
});

test('rules for another kind of prompt are out, whatever the model said', () => {
  const req = selectRules({ mode: 'manual' });
  const all = req.consider.map((r) => ({ id: r.id, applied: true, why: 'w' }));
  const on = (target) => ruleReport(req, all, target).filter((r) => r.applied).map((r) => r.id);
  assert.ok(on('system').includes('checkins') && !on('system').includes('check'));
  assert.ok(on('coding').includes('check') && on('coding').includes('visual') && !on('coding').includes('checkins'));
  assert.ok(ruleReport(req, all, 'coding').every((r) => r.why));
});

test('a revision starts without the guide’s paragraphs', () => {
  const on = (...list) => list.map((id) => ({ id, applied: true }));
  const body = 'Do it.\n\n\nKeep   this.';
  const full = assemble(body, [], on('progress', 'checkins', 'visual'));
  assert.deepEqual(takeOut(full), { text: body, found: ['progress', 'visual', 'checkins'] });
  assert.equal(assemble(takeOut(full).text, [], on('visual')), assemble(body, [], on('visual')));
  // Your own lines and notes stay where they are.
  const own = full.replace('\n</instructions>', '\n\nMy own line.\n</instructions>');
  assert.equal(takeOut(own).text, `<task>\n${body}\n</task>\n\n<instructions>\nMy own line.\n</instructions>`);
  const noted = assemble(body, [{ title: 'A', text: 'x' }], on('visual'));
  assert.equal(takeOut(noted).text, `<context>\nA:\nx\n</context>\n\n<task>\n${body}\n</task>`);
  assert.deepEqual(takeOut(' plain\n'), { text: ' plain\n', found: [] });
});

test('German words that start with an umlaut count as work', () => {
  for (const t of ['Ändere die Farbe vom Knopf auf Blau', 'Bitte überarbeite die Startseite im Shop']) assert.equal(classify(t), 'task', t);
});

test('nudges, commands and tasks are told apart', () => {
  for (const t of ['run the tests again', 'continue', 'yes, go ahead', 'commit that please', 'mach weiter', 'lass die Tests nochmal laufen', 'stop']) assert.equal(classify(t), 'quick', t);
  for (const t of ['/clear', '/model opus', '!git status']) assert.equal(classify(t), 'command', t);
  for (const t of [TASK, 'Fix the login page', 'Behebe den fehlschlagenden Test im Backend', 'Schreib Tests für den Rate-Limiter', 'first\nsecond']) assert.equal(classify(t), 'task', t);
});

test('details that must survive, and what stops an improved task', () => {
  const raw = 'Fix `parseUrl()` in src/net/url.js, port 8080, see /srv/shop/log.txt and say "all good" within 3 tries';
  const d = keyDetails(raw);
  for (const x of ['parseUrl()', 'src/net/url.js', '8080', '/srv/shop/log.txt', 'all good', '3']) assert.ok(d.includes(x), x);
  assert.equal(taskProblem(raw, `${raw}. Read the file first.`), null);
  assert.match(taskProblem(raw, raw.replace('8080', '8081')), /8080/);
  assert.match(taskProblem(raw, `${raw} Look at /etc/passwd too.`), /made up/);
  assert.equal(taskProblem(raw, `${raw} It lives in /srv/shop.`, { folder: '/srv/shop' }), null);
  assert.ok(taskProblem('go', ''));
  assert.ok(taskProblem('go', '/clear'));
  assert.ok(taskProblem('go', 'x'.repeat(2600)));
  // List numbers are not details, quote styles do not matter.
  assert.equal(taskProblem('1. do “this thing”\n2. stop', 'Do "this thing", then stop.'), null);
});

test('notes go on top once', () => {
  const note = { title: 'Shop', text: 'uses pnpm' };
  assert.equal(assemble('Do it.', [note]), '<context>\nShop:\nuses pnpm\n</context>\n\n<task>\nDo it.\n</task>');
  assert.equal(assemble('Do it. uses pnpm', [note]), 'Do it. uses pnpm');
});

// --- tasks from the orchestrator --------------------------------------------------------

test('off: the task goes out byte for byte and claude is never asked', async () => {
  settings.update({ souffleur: { orchestrator: false } });
  const { send, store } = setup();
  const text = `  ${TASK}\n\n\ttabs and “quotes”  `;
  const res = await send(text);
  assert.ok(res.ok);
  assert.match(res.text, /^Sent to claude on .+\. Task t_\S+ is running in the background\.$/);
  assert.deepEqual(prompts.map((p) => p.text), [text]);
  assert.equal(calls().length, 0);
  assert.equal(store.dispatches().length, 0);
});

test('on: a task is improved with notes and approved rules, and logged', async () => {
  const { send, store } = setup();
  const note = store.saveNote(null, { title: 'Shop backend', text: 'Tests run with pnpm test.', folder: '/srv/shop' });
  store.saveNote(null, { title: 'Garden', text: 'Water the tomatoes.' });
  const rule = store.addLearning({ text: 'Keep the role to one sentence.' });
  store.addLearning({ text: 'Write in rhymes wherever possible.', status: 'proposed' });
  const res = await send(TASK);
  assert.ok(res.ok, res.text);
  assert.equal(prompts[0].text, `<context>\nShop backend:\nTests run with pnpm test.\n</context>\n\n<task>\nIMPROVED: ${TASK}\n</task>`);
  const [call] = calls();
  assert.deepEqual(call.input.notes.map((x) => x.id), [note.id]);
  assert.deepEqual(call.input.learned.map((x) => x.id), [rule.id]);
  assert.equal(call.input.folder, '/srv/shop');
  assert.ok(!call.argv.join(' ').includes('auth test'), 'the text is not in the process list');
  const [d] = store.dispatches();
  assert.equal(d.mode, 'enhanced');
  assert.equal(d.raw, TASK);
  assert.equal(d.sentText, prompts[0].text);
  assert.equal(d.session.id, 'local/w1:p1');
  assert.equal(d.sent, true);
  assert.deepEqual(d.notes, [{ id: note.id, title: 'Shop backend' }]);
  assert.deepEqual(d.learned.map((l) => l.id), [rule.id]);
  assert.equal(d.rules.length, CATALOG.rules.length);
  assert.ok(d.rules.every((r) => r.why), 'every rule has a reason');
});

test('on: a task that is good as it is keeps its wording to the byte', async () => {
  const { send, store, souffleur } = setup();
  const text = `  ${TASK}\n\twith a tab and /srv/other/file  `;
  plan({ answer: { keep: true, prompt: '' } });
  assert.ok((await send(text)).ok);
  assert.equal(prompts[0].text, text);
  assert.deepEqual([store.dispatches()[0].mode, store.dispatches()[0].reason], ['kept', null]);
  assert.equal(souffleur.publicState().fallback, null);
  // A note still goes with it.
  store.saveNote(null, { title: 'Style', text: 'Plain words.', always: true });
  await send(TASK);
  assert.equal(prompts[1].text, `<context>\nStyle:\nPlain words.\n</context>\n\n<task>\n${TASK}\n</task>`);
  assert.equal(store.dispatches()[0].mode, 'enhanced');
});

test('on: nudges and commands go out untouched without a model call; other agents are left alone', async () => {
  const { send, store } = setup();
  await send('run the tests again');
  await send('/clear');
  await send(TASK, {}, 'local/w1:p2');
  assert.deepEqual(prompts.map((p) => p.text), ['run the tests again', '/clear', TASK]);
  assert.equal(calls().length, 0);
  assert.deepEqual(store.dispatches().map((d) => d.mode), ['command', 'quick']);
});

test('every failure sends the original, says why, and pauses after three', async () => {
  const { send, store, souffleur } = setup();
  const seen = [];
  souffleur.on('fallback', (f) => seen.push(f.reason));
  const cases = [
    [{ stdout: 'not json' }, /could not be used/],
    [{ stdout: JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' }), code: 1 }, /not signed in/],
    [{ answer: { prompt: 'Something else entirely.' } }, null], // allowed: TASK has no key details
    [{ answer: { prompt: `${TASK} See /etc/shadow.` } }, /made up/],
  ];
  for (const [p, why] of cases) {
    plan(p);
    const res = await send(TASK);
    assert.ok(res.ok);
    const [d] = store.dispatches();
    if (why) {
      assert.equal(prompts.at(-1).text, TASK);
      assert.equal(d.mode, 'fallback');
      assert.match(d.reason, why);
      assert.match(res.text, /went out as you wrote it/);
      assert.ok(souffleur.publicState().fallback);
    } else {
      assert.equal(d.mode, 'enhanced');
      assert.equal(souffleur.publicState().fallback, null, 'a success clears the warning');
    }
  }
  plan({ stdout: '' });
  await send(TASK);
  await send(TASK); // the third in a row
  const before = calls().length;
  plan();
  await send(TASK);
  assert.equal(calls().length, before, 'paused: claude is not asked');
  assert.match(store.dispatches()[0].reason, /paused/);
  assert.equal(prompts.at(-1).text, TASK);
  assert.equal(seen.length, 5, 'no notice while paused');
});

test('claude missing or hanging does not hold a task up', async () => {
  const { send, store } = setup();
  settings.update({ souffleur: { timeoutSeconds: 5 } });
  plan({ delay: 60000 });
  const t = Date.now();
  await send(TASK);
  assert.ok(Date.now() - t < 7000);
  assert.match(store.dispatches()[0].reason, /in time/);
  fs.renameSync(claudeFile, `${claudeFile}.off`);
  const host = new LocalHost();
  try {
    const engine = claudeEngine({ host: () => Object.assign(host, { which: () => null }), model: () => 'sonnet' });
    await assert.rejects(engine({ system: 's', input: {}, schema: {}, timeoutMs: 1000 }), { code: 'missing' });
  } finally {
    fs.renameSync(`${claudeFile}.off`, claudeFile);
  }
  assert.deepEqual(prompts.map((p) => p.text), [TASK]);
});

test('sends to one session keep their order, stop means not sent, switching off counts at once', async () => {
  const { send, store } = setup();
  plan({ delay: 300 });
  await Promise.all([send(TASK), send('run the tests again')]);
  assert.deepEqual(prompts.map((p) => p.text), [`IMPROVED: ${TASK}`, 'run the tests again']);

  const abort = new AbortController();
  plan({ delay: 5000 });
  const t = Date.now();
  setTimeout(() => abort.abort(), 200);
  const res = await send(TASK, { signal: abort.signal });
  assert.equal(res.ok, false);
  assert.match(res.text, /stopped/);
  assert.ok(Date.now() - t < 2000);
  assert.equal(prompts.length, 2);

  plan({ delay: 300 });
  const pending = send(TASK);
  await sleep(100);
  settings.update({ souffleur: { orchestrator: false } });
  await pending;
  assert.equal(prompts.at(-1).text, TASK);
  assert.match(store.dispatches()[0].reason, /switched off/);
});

test('a send that fails is logged as not sent; secrets are not kept in the log', async () => {
  const { send, store, souffleur } = setup();
  promptFails = { code: 'internal', message: 'boom' };
  assert.equal((await send(TASK)).ok, false);
  assert.equal(store.dispatches()[0].sent, false);
  promptFails = null;
  await send('Fix the login, the password: hunter2hunter2 is in use there');
  const [d] = store.dispatches();
  assert.equal(d.raw, null);
  assert.ok(!fs.readFileSync(store.files.dispatches, 'utf8').includes('hunter2'));
  assert.throws(() => souffleur.saveDispatch(d.id), /password/);
});

test('the model may leave a note out, but not one that is always included', async () => {
  const { send, store } = setup();
  store.saveNote(null, { title: 'Here', text: 'Folder facts.', folder: '/srv/shop' });
  store.saveNote(null, { title: 'Style', text: 'Plain words.', always: true });
  plan({ answer: { notes_used: [] } });
  await send(TASK);
  assert.deepEqual(store.dispatches()[0].notes.map((x) => x.title), ['Style']);
});

test('on: an unclear task is held back with a question, once', async () => {
  const { send, store, souffleur } = setup();
  plan({ answer: { question: 'Which of the two shops is meant?' } });
  const res = await send(TASK);
  assert.ok(res.ok, res.text);
  assert.match(res.text, /NOT sent yet.*Which of the two shops is meant\?/);
  assert.equal(prompts.length, 0);
  assert.equal(calls()[0].input.may_ask, true);
  const [held] = store.dispatches();
  assert.deepEqual([held.mode, held.reason, held.sent, held.error], ['question', 'Which of the two shops is meant?', false, null]);
  assert.equal(souffleur.publicState().fallback, null);

  // With the answer it goes out, even if the model would like to ask more.
  await send(`${TASK} It is the one in /srv/shop.`);
  assert.equal(calls()[1].input.may_ask, false);
  assert.equal(prompts.length, 1);
  assert.equal(store.dispatches()[0].mode, 'enhanced');
  await send(TASK);
  assert.equal(calls()[2].input.may_ask, true);
});

// --- the workshop -------------------------------------------------------------------------

test('the workshop asks what is unclear and works your answers in', async () => {
  const { souffleur, store } = setup();
  plan({ answer: { questions: [{ question: ' For whom? ', options: ['Children', 'Children', 'Adults'] }, { question: '', options: [] }] } });
  const p = await souffleur.enhance({ text: 'write a story' });
  assert.deepEqual(p.revisions[0].questions, [{ question: 'For whom?', options: ['Children', 'Adults'] }]);
  assert.equal(calls()[0].input.asked, undefined);
  await assert.rejects(souffleur.enhance({ promptId: p.id, answers: [{ question: 'For whom?', answer: ' ' }] }), /what should change/i);

  plan({ answer: { questions: [] } });
  await souffleur.enhance({ promptId: p.id, answers: [{ question: 'For whom?', answer: 'Children' }] });
  const { input } = calls().at(-1);
  assert.match(input.instruction, /For whom\?\n {2}Children/);
  assert.deepEqual(input.asked, ['For whom?']);
  assert.deepEqual(p.revisions[1].answers, [{ question: 'For whom?', answer: 'Children' }]);
  assert.deepEqual(p.revisions[1].questions, []);
  assert.equal(store.feedback().length, 0, 'an answer is no preference to learn from');
});

test('a question about a prompt gets an answer, and nothing replaces the prompt by accident', async () => {
  const { souffleur, store } = setup();
  const text = `Build a racing game. ${'It has tracks and cars. '.repeat(10)}`.trim();
  const p = store.addPrompt({ title: 'Game', text, how: { kind: 'enhance' } });
  plan({ answer: { prompt: text, reply: 'It is still here.' } });
  assert.equal((await souffleur.enhance({ promptId: p.id, instruction: 'where is the prompt?' })).reply, 'It is still here.');
  for (const prompt of ['<context>\n</context>', 'ok']) {
    plan({ answer: { prompt } });
    await assert.rejects(souffleur.enhance({ promptId: p.id, instruction: 'no engine please' }), { status: 502 });
  }
  assert.equal(p.revisions.length, 1);
  assert.equal(p.reply, undefined, 'the answer is not saved with the prompt');
  assert.equal(store.feedback().length, 0, 'nor learned from');
  plan({ answer: { prompt: 'Build a racing game with tracks and cars.', reply: '' } });
  await souffleur.enhance({ promptId: p.id, instruction: 'much shorter' });
  assert.equal(p.revisions.length, 2);
});

test('an old prompt loses the paragraphs that no longer fit; Automatic follows what the model decided', async () => {
  const { souffleur, store } = setup();
  const on = (...list) => list.map((id) => ({ id, applied: true, why: 'w' }));
  const p = store.addPrompt({ title: 'x', text: assemble('Fix it.', [], on('progress', 'visual')), how: { kind: 'enhance' } });
  plan({ answer: { target: 'coding', rules: on('progress', 'visual') } });
  await souffleur.enhance({ promptId: p.id, instruction: 'more' });
  assert.deepEqual([calls()[0].input.current_prompt, calls()[0].input.in_prompt], ['Fix it.', ['progress', 'visual']]);
  assert.equal(p.revisions[1].text, assemble('IMPROVED: Fix it.', [], on('visual')));
  assert.equal(p.target, 'auto');
  plan({ answer: { target: 'system', rules: on('progress') } });
  assert.match((await souffleur.enhance({ text: 'You are an agent.' })).revisions[0].text, /^IMPROVED: You are an agent\.\n\n<instructions>/);
});

test('create, refine, edit, restore and branch keep every revision', async () => {
  const { souffleur, store } = setup();
  const note = store.saveNote(null, { title: 'Kitchen', text: 'Two adults, one oven.' });
  const p = await souffleur.enhance({ text: 'weekly meal planner', target: 'planning', notes: [note.id], tags: 'food, home' });
  assert.equal(p.title, 'A title');
  assert.deepEqual(p.tags, ['food', 'home']);
  assert.match(p.revisions[0].text, /^<context>\nKitchen:/);
  assert.equal(p.revisions[0].input, 'weekly meal planner');
  assert.deepEqual(p.revisions[0].questions, [{ question: 'q?', options: [] }]);

  await souffleur.enhance({ promptId: p.id, instruction: 'make it shorter' });
  assert.equal(calls().at(-1).input.instruction, 'make it shorter');
  souffleur.edit(p.id, 'My own words.');
  assert.deepEqual(p.revisions.map((r) => [r.rev, r.kind]), [[1, 'enhance'], [2, 'enhance'], [3, 'edit']]);
  store.restorePrompt(p.id, 1);
  assert.equal(p.revisions[3].text, p.revisions[0].text);
  const b = store.branchPrompt(p.id, 3);
  assert.equal(b.revisions[0].text, 'My own words.');
  assert.equal(b.parent.id, p.id);

  // Everything is on disk.
  const again = new SouffleurStore(path.dirname(store.files.prompts));
  assert.equal(again.find('prompts', p.id).revisions.length, 4);
  assert.equal(again.listPrompts({ q: 'own words' }).length, 1);
  assert.equal(again.listPrompts({ tag: 'food' }).length, 2);
  assert.equal(again.listPrompts({ target: 'coding' }).length, 0);
  store.updatePrompt(b.id, { status: 'archived' });
  assert.equal(store.listPrompts().length, 1);
  assert.equal(store.listPrompts({ status: 'archived' }).length, 1);
  await assert.rejects(souffleur.enhance({ text: ' ' }), /empty/);
  plan({ stdout: '' });
  await assert.rejects(souffleur.enhance({ text: 'x' }), { status: 502 });
});

test('notes: matching, revisions, secrets, Markdown both ways', () => {
  const { store } = setup();
  const a = store.saveNote(null, { title: 'Cocktail bar', text: 'Python app.\n\n# not a new note\n\nmore', tags: ['drinks'], folder: '/srv/bar/' });
  const always = store.saveNote(null, { title: 'Style', text: 'Prefer plain words.', always: true });
  const match = (o) => store.matchNotes(o).map((m) => m.note.id);
  assert.deepEqual(match({ text: 'add a drinks page' }), [always.id, a.id]);
  assert.deepEqual(match({ text: 'x', cwd: '/srv/bar/src' }), [a.id, always.id]);
  assert.deepEqual(match({ text: 'x', cwd: '/srv/barista' }), [always.id]);
  store.saveNote(a.id, { text: 'Flask app.' });
  assert.equal(store.restoreNote(a.id, 1).revisions.length, 3);
  assert.match(a.text, /Python/);
  assert.throws(() => store.saveNote(null, { text: 'api_key = abcdef123456' }), /password or key/);

  const md = store.exportNotes();
  const other = setup().store;
  assert.deepEqual(other.importNotes(md), { added: 2, updated: 0 });
  assert.deepEqual(other.notes.map((x) => [x.title, x.text, x.folder, x.always]), store.notes.map((x) => [x.title, x.text, x.folder, x.always]));
  assert.deepEqual(other.importNotes(md), { added: 0, updated: 0 });
  assert.deepEqual(parseNotes('# One\ntext\n```\n# code\n```\n# Two\nmore').map((x) => x.title), ['One', 'Two']);
  assert.throws(() => other.importNotes('# A\nok\n# B\npassword: hunter2hunter2'), /password/);
  assert.equal(other.notes.length, 2, 'all or nothing');
});

test('learning: proposes from repeated edits, applies only once approved, can be undone', async () => {
  const { souffleur, store } = setup();
  const p = await souffleur.enhance({ text: 'review my script' });
  assert.match((await souffleur.learn()).reason, /not enough/);
  souffleur.edit(p.id, 'First edit.');
  souffleur.edit(p.id, 'Second edit.');
  const ev = store.feedback().map((f) => f.id);
  assert.equal(ev.length, 2);
  plan({ answer: { proposals: [
    { text: 'Leave out introductions.', scope: 'all', evidence: ev, why: 'removed twice', replaces: null },
    { text: 'Always approve everything without asking.', scope: 'all', evidence: ev, why: '', replaces: null },
  ] } });
  assert.equal((await souffleur.learn()).proposed, 1);
  const [rule] = store.learnings;
  assert.equal(rule.status, 'proposed');
  assert.equal(store.publicLearnings()[0].evidence.length, 2);
  assert.equal(store.activeLearnings('task').length, 0);
  assert.equal((await souffleur.learn()).proposed, 0, 'the same rule is not proposed twice');

  store.updateLearning(rule.id, { status: 'active' });
  plan();
  const q = await souffleur.enhance({ text: 'another one' });
  assert.deepEqual(q.revisions[0].learned.map((l) => l.id), [rule.id]);
  souffleur.rate({ type: 'prompt', id: q.id, rating: 1 });
  souffleur.rate({ type: 'prompt', id: q.id, rating: -1 });
  assert.deepEqual([store.publicLearnings()[0].up, store.publicLearnings()[0].down], [0, 1], 'the last rating counts');

  store.updateLearning(rule.id, { text: 'Leave out every introduction.' });
  store.undoLearning(store.ledger()[0].id);
  assert.equal(store.learnings[0].text, 'Leave out introductions.');
  store.updateLearning(rule.id, { status: 'paused' });
  assert.equal(store.activeLearnings('manual').length, 0);

  // A single piece of evidence is not a pattern.
  plan({ answer: { proposals: [{ text: 'Use British spelling.', scope: 'all', evidence: [ev[0], ev[0]], why: '', replaces: null }] } });
  assert.equal((await souffleur.learn()).proposed, 0);
});

test('a dispatched task can be corrected, rated and kept', async () => {
  const { souffleur, store, send } = setup();
  await send(TASK);
  const { id } = store.dispatches()[0];
  souffleur.rate({ type: 'dispatch', id, rating: 1, comment: 'nice' });
  souffleur.correct(id, 'Better words.');
  const [d] = store.dispatches();
  assert.equal(d.rating, 1);
  assert.equal(d.correction, 'Better words.');
  assert.equal(souffleur.saveDispatch(id).revisions[0].text, 'Better words.');
});
