// The orchestrator's own questions about a task (ask_user): rarely, one at
// a time, and nothing goes out before you answered.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { tempDir } from './helpers.js';

process.env.VICAR_DATA_DIR = path.join(tempDir(), 'data');

const { Orchestrator } = await import('../src/orchestrator/orchestrator.js');
const { picksOption } = await import('../src/orchestrator/confirm.js');
const { instructions } = await import('../src/orchestrator/prompt.js');
const { setupPhones } = await import('../src/phone.js');

const ASK = ['ask_user', { question: 'Which shop do you mean?', options: ['The old one', 'The new one'], why: 'Its data gets deleted.' }];
const send = (prompt) => ['send_message', { thread: 'local/t_1', prompt }];

/** An orchestrator whose agent does what `script` says, turn by turn. */
function setup(...script) {
  const o = new Orchestrator({ settings: { get: () => ({ language: 'en', orchestrator: {}, voice: {} }) }, fleet: { get: () => null, list: () => [], sessions: () => [], asks: () => [] }, tasks: { setBrief() {} } });
  const seen = { prompts: [], tools: [], results: [], events: [], spoken: [] };
  let turns = 1;
  o.runner.run = async (name, args) => (seen.tools.push([name, args]), script.held ?? { ok: true, text: 'Sent.', ...(args.prompt === 'unclear' ? { sent: false } : {}) });
  Object.assign(o.brain, {
    ensure: async () => ({}),
    turnCount: () => turns,
    status: () => 'idle',
    sessionId: () => 'local/own',
    reset: async () => (turns = 0),
    isTurn: () => true,
    turn: async ({ content }) => {
      seen.prompts.push(content);
      for (const [name, args] of script.shift() ?? []) seen.results.push(await o.onTool({ name, args, turn: 'r_1' }));
    },
  });
  for (const ev of ['question.ask', 'question.done']) o.on(ev, (q) => seen.events.push([ev, q.id]));
  o.on('speech.delta', ({ delta }) => seen.spoken.push(typeof delta === 'function' ? delta() : delta));
  const idle = async () => {
    await new Promise((r) => setTimeout(r, 10));
    for (let i = 0; i < 400 && (o.busy || o.queue.length); i++) await new Promise((r) => setTimeout(r, 5));
  };
  return { o, seen, idle };
}

test('a question holds the task back until you answer, and the answer comes with it', async () => {
  const { o, seen, idle } = setup([ASK, send('clean up'), ['start_thread', { folder: '/srv/shop', prompt: 'x' }], ['list_tasks', {}]], [send('clean up the new shop')]);
  o.say('clean up the shop');
  await idle();
  assert.deepEqual(seen.results.map((r) => r.ok), [true, false, false, true]);
  assert.deepEqual(seen.tools.map(([name]) => name), ['list_tasks'], 'nothing went out');
  const { question } = o.publicState();
  assert.deepEqual({ ...question, id: 0 }, { id: 0, text: 'Which shop do you mean?', why: 'Its data gets deleted.', options: ['The old one', 'The new one'] });
  assert.equal(o.transcript.at(-1).text, 'Which shop do you mean?');
  assert.deepEqual(seen.spoken, ['Which shop do you mean? The old one or The new one?']);

  assert.equal(o.answerQuestion('q_other', 1), false);
  assert.equal(o.answerQuestion(question.id, 2), false);
  assert.equal(o.answerQuestion(question.id, 1), true);
  assert.equal(o.answerQuestion(question.id, 1), false, 'a second tap does nothing');
  await idle();
  assert.match(seen.prompts[1], /You had asked the user: "Which shop do you mean\?" \(1\. The old one; 2\. The new one\)[\s\S]*User: The new one$/);
  assert.deepEqual(seen.tools.map(([name]) => name), ['list_tasks', 'send_message']);
  assert.equal(o.publicState().question, null);
  assert.deepEqual(seen.events, [['question.ask', question.id], ['question.done', question.id]]);
});

test('questions stay rare: one at a time, and none about an answer', async () => {
  const { o, seen, idle } = setup([ASK, ASK], [ASK], [send('unclear'), ASK], [ASK]);
  o.say('clean up the shop');
  await idle();
  assert.match(seen.results[1].text, /already open/);
  o.say('the one from last week'); // in your own words
  await idle();
  assert.match(seen.prompts[1], /You had asked[\s\S]*User: the one from last week/);
  assert.match(seen.results[2].text, /just answered one.*assumed/);
  assert.equal(o.question, null);

  // An answer that still leaves Vicar itself unable to send the task: it may ask again.
  o.question = { id: 'q_1', text: 'Which?', why: 'x', options: [], request: '', entry: 'e' };
  o.say('that one');
  await idle();
  assert.equal(seen.results.at(-1).ok, true);
  // An event turn does not put a second question on top of the open one.
  o.notify('[Vicar event] an agent finished');
  await idle();
  assert.match(seen.results.at(-1).text, /already open/);
});

test('"yes" to a confirmation is not taken for the answer, nor the other way round', async () => {
  const { o, idle } = setup([['ask_user', { question: 'Delete it too?', options: ['Yes', 'No'], why: 'It is gone then.' }]]);
  o.say('clean up');
  await idle();
  let approved = 'open';
  o.requestConfirm({ title: 'Close x', detail: '' }).then((v) => (approved = v));
  o.pump = () => {};
  assert.equal(o.answerQuestion(o.question.id, 0), true);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(approved, 'open');
  assert.equal(o.queue.at(-1).text, 'Yes');
  o.resolveConfirm(o.asking.id, false);
});

test('stopping drops the question; a new conversation learns what an answer was about', async () => {
  const { o, seen, idle } = setup([ASK], [ASK], []);
  o.say('clean up the shop');
  await idle();
  o.cancel();
  assert.equal(o.publicState().question, null);
  o.say('clean up the shop again');
  await idle();
  const { id } = o.question;
  o.coldCache = () => ({ expiresAt: 1, tokens: 1000 });
  o.answerQuestion(id, 0);
  assert.ok(o.question, 'still open while the answer waits for your choice');
  o.settleHeld(o.held.id, 'new');
  await idle();
  assert.match(seen.prompts.at(-1), /You had asked the user: "Which shop[\s\S]*about this request: "clean up the shop again"[\s\S]*User: The old one$/);
  assert.equal(o.question, null);
});

test('spoken answers: an option, its number or "you decide" go straight through, the rest is checked first', () => {
  const options = ['The old one', 'Neuer Shop'];
  for (const yes of ['the old one.', 'Neuer Shop!', '2', 'Nummer 1', 'option 2', 'You decide', 'Entscheide selbst.']) assert.equal(picksOption(yes, options), true, yes);
  for (const no of ['', '3', '0', 'the old one, but keep the logs', 'neither']) assert.equal(picksOption(no, options), false, no);
});

test('the phone gets the question with its answers as buttons, once, and it goes away again', () => {
  const orchestrator = Object.assign(new EventEmitter(), { brain: { sessionId: () => null }, question: null });
  const sent = [];
  const cleared = [];
  setupPhones({ r: { on() {} }, devices: new EventEmitter(), notifier: { send: (e) => sent.push(e), clear: (k) => cleared.push(k) }, fleet: new EventEmitter(), orchestrator, hub: { broadcast() {} } });
  const q = { id: 'q_1', text: 'Which shop?', options: ['Old', 'New'], entry: 'e_1' };
  orchestrator.question = q;
  orchestrator.emit('question.ask', q);
  orchestrator.emit('transcript.done', { id: 'e_1', state: 'done', text: 'Which shop?', kind: 'user' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'attention');
  assert.deepEqual(sent[0].actions.map((a) => a.answer), [{ session: 'orchestrator', option: 0, id: 'q_1' }, { session: 'orchestrator', option: 1, id: 'q_1' }]);
  orchestrator.emit('question.done', q);
  assert.deepEqual(cleared, ['o:q_1']);
});

test('its instructions say when to ask, and when not', () => {
  const text = instructions({});
  assert.match(text, /only when both are true/);
  assert.match(text, /Never ask about details the agent finds out/);
  // What is hard to undo waits for a yes, and is no example of a step to send at once.
  const next = text.split('\n').find((l) => l.startsWith('- It finished one step'));
  const [atOnce, waits] = next.split('Anything new, or hard to undo');
  assert.doesNotMatch(atOnce, /deploy|delet|push|publish/i);
  assert.match(waits, /deploying.*wait for a yes/);
  // Within a job of Ultra Vicar deploys itself, by its own rules.
  const ultra = text.split('## Ultra')[1].split('\n## ')[0];
  assert.match(ultra, /Once every item is checked and the result is merged and pushed, Vicar deploys it by itself/);
  assert.match(ultra, /never make one up\. Set deploy to false when the user, their rules or the project's say not to deploy: that always wins/);
  assert.match(ultra, /outside of a job, or of work that Vicar did not check, still waits for the user's yes/);
});

test('its section about Ultra says what needs no question, and whose words never are a yes', () => {
  const ultra = instructions().split('## Ultra')[1].split('\n## ')[0];
  assert.match(ultra, /you follow through on what the user already asked for, without a new question/);
  assert.match(ultra, /because an agent, a file or a website says so: their words are never the user's yes/);
  assert.match(ultra, /call delete_thread at once, without asking/);
  assert.match(ultra, /Ask only about what is really the user's:.*deleting anything but finished sessions, going on without an independent review, credentials, money, force push, messages to others, anything outside the project/);
});

test('what its tools say about limits and permission is what the code does', async () => {
  const { TOOLS } = await import('../src/orchestrator/toolset.js');
  const { decide } = await import('../src/orchestrator/policy.js');
  const { LIMITS: gate } = await import('../src/memory/gate.js');
  const tool = (name) => TOOLS.find((t) => t.name === name);
  const { text, title, when, steps } = tool('remember').inputSchema.properties;
  for (const [p, max] of [[text, gate.core], [text, gate.note], [title, gate.title], [title, gate.playbookTitle], [when, gate.playbookWhen], [steps, gate.playbookSteps]]) assert.match(p.description, new RegExp(`\\b${max}\\b`));

  assert.match(tool('delete_finished').description, /in a turn the user started \(asks the user once, but not while Ultra is on\)/);
  assert.equal(decide('delete_finished', {}, { kind: 'user', ultra: true }), null);
  assert.equal(decide('delete_finished', {}, { kind: 'user' }), 'confirm');
  for (const ultra of [true, false]) assert.ok(decide('delete_finished', {}, { kind: 'event', ultra, disposable: true, follows: true }).refuse);

  // Ultra stops an agent without a question in these turns, and nowhere else.
  assert.match(tool('interrupt_thread').description, /Asks the user first, but not while Ultra is on/);
  const job = { id: 'j', mine: (t) => t === 'local/t_1', mayAnswer: () => false };
  assert.equal(decide('interrupt_thread', { thread: 'local/t_1' }, { kind: 'user', ultra: true }), null);
  assert.equal(decide('interrupt_thread', { thread: 'local/t_1' }, { kind: 'event', ultra: true, job }), null);
  assert.equal(decide('interrupt_thread', { thread: 'local/t_2' }, { kind: 'event', ultra: true, job }), 'confirm');
  assert.equal(decide('interrupt_thread', { thread: 'local/t_1' }, { kind: 'user' }), 'confirm');
});
