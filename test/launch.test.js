// Starting agents and handing them their first message (launch.js), against a
// scripted stand-in for a herdr machine.

import test from 'node:test';
import assert from 'node:assert/strict';
import { NotInstalledError, promptAgent, waitForAgent } from '../src/orchestrator/launch.js';

function machine(handlers) {
  const calls = [];
  return {
    label: 'box',
    calls,
    async call(method, params) {
      calls.push([method, params]);
      const fn = handlers[method];
      if (!fn) throw Object.assign(new Error(`no ${method}`), { code: 'unknown_method' });
      return fn(params);
    },
  };
}

test('a missing program is reported as not installed', async () => {
  const m = machine({
    'agent.get': () => ({ agent: null }),
    'pane.read': () => ({ read: { text: '$ cursor-agent\nbash: cursor-agent: command not found\n$ ' } }),
  });
  await assert.rejects(waitForAgent(m, 'w1:p1', 'cursor', { timeoutMs: 8000 }), (err) => {
    assert.ok(err instanceof NotInstalledError);
    assert.match(err.message, /Cursor CLI is not installed on box/);
    return true;
  });
});

test('waiting for a started agent: ready, or stopped at a question', async () => {
  let n = 0;
  const m = machine({ 'agent.get': () => ({ agent: { agent_status: ++n < 3 ? 'unknown' : 'blocked' } }), 'pane.read': () => ({ read: { text: '' } }) });
  assert.equal(await waitForAgent(m, 'w1:p1', 'agy', { timeoutMs: 8000 }), 'blocked');
});

test('a first message swallowed by a settling agent is sent again', async () => {
  let prompts = 0;
  const m = machine({
    'agent.prompt': () => {
      prompts += 1;
      if (prompts === 1) throw Object.assign(new Error('stalled'), { code: 'agent_prompt_stalled' });
      return { type: 'agent_prompted', agent: { agent_status: 'idle' } };
    },
    'pane.read': () => ({ read: { text: '┃  Ask anything…' } }),
  });
  const res = await promptAgent(m, 'w1:p1', 'hello there, agent', { wait: { timeout_ms: 1000 } });
  assert.equal(res.agent.agent_status, 'idle');
  assert.equal(prompts, 2);
});

test('a message left in the input box is submitted with Enter, not typed twice', async () => {
  let status = 'idle';
  const m = machine({
    'agent.prompt': () => {
      throw Object.assign(new Error('stalled'), { code: 'agent_prompt_stalled' });
    },
    'pane.read': () => ({ read: { text: '> hello there, agent\n' } }),
    'agent.send_keys': ({ keys }) => {
      assert.deepEqual(keys, ['enter']);
      status = 'working';
      setTimeout(() => (status = 'idle'), 300);
      return { type: 'ok' };
    },
    'agent.get': () => ({ agent: { agent_status: status } }),
    'agent.wait': async () => {
      await new Promise((r) => setTimeout(r, 400));
      return { type: 'agent_waited' };
    },
  });
  const res = await promptAgent(m, 'w1:p1', 'hello there, agent', { wait: { timeout_ms: 5000 } });
  assert.equal(res.agent.agent_status, 'idle');
  assert.equal(m.calls.filter(([method]) => method === 'agent.prompt').length, 1);
});
