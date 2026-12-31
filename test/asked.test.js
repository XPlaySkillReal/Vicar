// What an agent asks, in the conversation: with your answer, wherever you gave it,
// and never as "no longer needed" while that answer is on its way.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { repo, stage } from './play.js';
import { until } from './app-helpers.js';

let s;
before(async () => {
  s = await stage();
  // A slow host: the thread lets go of its ask long before the call comes back.
  for (const name of ['thread.answer', 'thread.implement']) {
    const real = s.world.host.methods[name];
    s.world.host.methods[name] = async (p) => {
      const res = await real(p);
      await new Promise((r) => setTimeout(r, 500));
      return res;
    };
  }
});
after(() => s.end());

const note = async (title) => (await s.boot()).transcript.findLast((e) => e.ask?.name === title)?.ask;
/** Every state its note goes through until it is over, and the reply. */
async function course(title) {
  const states = [];
  const last = await until(async () => {
    const ask = await note(title);
    if (states.at(-1) !== ask.state) states.push(ask.state);
    return ask.state !== 'open' && ask;
  });
  return [...states, last.reply ?? null];
}

test('an answer from the page, one the orchestrator passes on, and a plan', async () => {
  const root = repo('asked');
  s.play.worker = async ({ t, text }) => {
    if (/Plan it/.test(text)) return t.proposePlan('# Do it');
    if (/implement/i.test(text)) return;
    await t.ask({ kind: 'approval', what: 'mcp', title: 'notes: brain_ask', detail: '{"question":"Which port?"}' });
  };
  await s.give('From the page', root);
  const first = await until(() => note('From the page'));
  assert.deepEqual([first.state, first.about], ['open', 'Which port?']);
  const [seen] = await Promise.all([course('From the page'), s.post('From the page', 'answer', { ask: first.id, reply: { decision: 'deny', message: 'later' } })]);
  assert.deepEqual(seen, ['open', 'answered', { decision: 'deny', message: 'later' }]);

  await s.give('By voice', root);
  const second = await until(() => note('By voice'));
  let res;
  s.play.orchestrator = async ({ tool }) => {
    res ??= await tool('answer', { thread: s.id('By voice'), ask: second.id, decision: 'allow' });
  };
  const [heard] = await Promise.all([course('By voice'), s.say('yes, let it')]);
  assert.deepEqual(heard, ['open', 'answered', { decision: 'allow' }]);
  assert.equal((await until(() => res)).ok, true, res.text);

  await s.give('Plan it', root);
  const plan = await until(() => note('Plan it'));
  const [done] = await Promise.all([course('Plan it'), s.post('Plan it', 'implement', { item: plan.id })]);
  assert.deepEqual(done, ['open', 'answered', { decision: 'implement' }]);
});

test('an ask that is taken back is over without an answer', async () => {
  s.play.worker = ({ t }) => t.ask({ kind: 'approval', what: 'command', title: 'x', detail: 'rm x' });
  await s.give('Taken back', repo('back'));
  await until(() => note('Taken back'));
  const [seen] = await Promise.all([course('Taken back'), s.post('Taken back', 'interrupt')]);
  assert.deepEqual(seen, ['open', 'withdrawn', null]);
});
