// Model and effort for new sessions: every supported agent, the defaults from
// the settings, and what wins over them.

import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fakeHerdr, tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = path.join(dir, 'data');
process.env.VICAR_HERDR_SOCKET = path.join(dir, 'herdr.sock');

const { Settings } = await import('../src/config.js');
const { Fleet } = await import('../src/herdr/fleet.js');
const { Tasks } = await import('../src/orchestrator/tasks.js');
const { ToolRunner } = await import('../src/orchestrator/tools.js');
const { parseCli } = await import('../src/orchestrator/cli.js');
const { AGENT_KINDS, checkChoice, modelSupport, startOptions } = await import('../src/orchestrator/harnesses.js');

const calls = [];
let running = [];
const log = (name, result) => (p) => (calls.push([name, p]), result);
const herdr = await fakeHerdr(process.env.VICAR_HERDR_SOCKET, {
  ping: () => ({ type: 'pong', version: '0.9.0', protocol: 1 }),
  'session.snapshot': () => ({ snapshot: { workspaces: [], tabs: [], panes: [], agents: running } }),
  'agent.list': () => ({ agents: [] }),
  'workspace.create': log('workspace', { root_pane: { pane_id: 'w9:p1' } }),
  'agent.start': log('start', {}),
  'agent.get': () => ({ agent: { agent_status: 'idle' } }),
  'agent.prompt': log('prompt', { agent: { agent_status: 'working' } }),
  'pane.read': () => ({ read: { text: '' } }),
  'agent.read': () => ({ read: { text: '' } }),
});
const settings = new Settings();
const fleet = new Fleet({ vault: { unlocked: false, on() {} } });
fleet.start();
for (let i = 0; i < 100 && fleet.get('local')?.status !== 'online'; i++) await sleep(30);
const files = {};
const host = (version = '1.2.0') => ({ runCommand: async () => version, keepFile: async (name, text) => ((files[name] = JSON.parse(text)), `/cache/${name}.json`) });
const tools = new ToolRunner({ fleet, settings, tasks: new Tasks(path.join(dir, 't.json')), hostFor: () => host(), confirm: async () => true });
const start = async (...argv) => {
  calls.length = 0;
  const res = await tools.run('start_agent', parseCli(['start', ...argv]).args);
  const of = (n) => calls.filter(([k]) => k === n).map(([, p]) => p);
  return { ...res, kind: of('start')[0]?.kind, args: of('start')[0]?.args, env: of('workspace')[0]?.env, prompts: of('prompt').map((p) => p.text) };
};
beforeEach(() => settings.update({ sessions: { agent: '', models: { claude: '', codex: '', qwen: '' }, efforts: { claude: '', codex: '', qwen: '' } } }));
after(() => {
  fleet.stopAll();
  herdr.close?.();
});

test('every supported agent can be given a model, and an effort level where it has one', async () => {
  const via = {};
  for (const kind of AGENT_KINDS) {
    const { efforts } = modelSupport(kind);
    const effort = efforts.length ? 'high' : '';
    const o = await startOptions(kind, { model: 'a/m1', effort }, () => host());
    const all = JSON.stringify([o, files]);
    assert.ok(all.includes('a/m1'), `${kind}: model`);
    if (effort) assert.ok(all.includes('high'), `${kind}: effort`);
    else via[kind] = 'name';
    delete files.droid;
    assert.deepEqual(await startOptions(kind, {}, () => assert.fail('asked the host')), { args: [], env: {}, commands: [] }, kind);
  }
  assert.deepEqual(Object.keys(via).sort(), ['cursor', 'devin', 'letta']);
});

test('the exact start options', async () => {
  const opt = (kind, model, effort, h = host()) => startOptions(kind, { model, effort }, () => h);
  assert.deepEqual((await opt('claude', 'opus', 'high')).args, ['--model', 'opus', '--effort', 'high']);
  assert.deepEqual((await opt('codex', 'x', 'low')).args, ['--model', 'x', '-c', 'model_reasoning_effort=low']);
  assert.deepEqual((await opt('kiro', '', 'low')).args, ['chat', '--effort', 'low']);
  assert.deepEqual((await opt('hermes', 'a/b', 'low')).args, ['chat', '--model', 'a/b', '--reasoning', 'low']);
  assert.deepEqual((await opt('kimi', 'k', 'max')), { args: ['--model', 'k'], env: { KIMI_MODEL_THINKING_EFFORT: 'max' }, commands: [] });
  assert.deepEqual((await opt('mastracode', 'a/b', 'low')), { args: [], env: { MASTRACODE_MODEL_ID: 'a/b' }, commands: ['/think low'] });
  assert.deepEqual((await opt('droid', 'm', 'low')).args, ['--settings', '/cache/droid.json']);
  assert.deepEqual(files.droid, { model: 'm', reasoningEffort: 'low' });
  // OpenCode 2 has no --model and only a server of its own reads the variable.
  const oc = await opt('opencode', 'a/b', 'high');
  assert.deepEqual(oc.args, []);
  assert.deepEqual(JSON.parse(oc.env.OPENCODE_CONFIG_CONTENT), { model: 'a/b', agent: { build: { model: 'a/b', variant: 'high' } } });
  assert.deepEqual((await opt('opencode', 'a/b', '', host('opencode v2.6.6'))).args, ['--standalone']);
});

test('what an agent cannot do is refused with a reason', () => {
  assert.throws(() => checkChoice('claude', { effort: 'ultra' }), /low, medium, high/);
  assert.throws(() => checkChoice('cursor', { effort: 'high' }), /part of the model/);
  assert.throws(() => checkChoice('kilo', { effort: 'high' }), /together with a model/);
  assert.throws(() => checkChoice('claude', { model: '--dangerously-skip-permissions' }), /not a model name/);
});

test('without settings nothing is added; defaults apply; what is named wins', async () => {
  let r = await start('claude', '/srv/shop');
  assert.ok(r.ok, r.text);
  assert.deepEqual([r.args, r.env], [[], undefined]);

  settings.update({ sessions: { agent: 'claude', models: { claude: 'opus' }, efforts: { claude: 'high' } } });
  r = await start('default', '/srv/shop');
  assert.equal(r.kind, 'claude');
  assert.deepEqual(r.args, ['--model', 'opus', '--effort', 'high']);
  assert.match(r.text, /model opus, effort high/);
  assert.deepEqual((await start('claude', '/srv/shop', '--effort', 'low')).args, ['--model', 'opus', '--effort', 'low']);
  assert.deepEqual((await start('claude', '/srv/shop', '--model', 'haiku')).args, ['--model', 'haiku']);
  assert.deepEqual((await start('claude', '/srv/shop', '--args', '--model haiku')).args, ['--model', 'haiku']);
  assert.deepEqual((await start('codex', '/srv/shop')).args, []);
  r = await start('claude', '/srv/shop', '--effort', 'silly');
  assert.equal(r.ok, false);
  assert.equal(calls.length, 0);
});

test('a slash command goes in before the task', async () => {
  settings.update({ sessions: { efforts: { qwen: 'high' } } });
  const r = await start('qwen', '/srv/shop', '--prompt', 'fix the tests');
  assert.deepEqual(r.prompts, ['/effort high', 'fix the tests']);
});

test('default without a setting: the agent this machine uses most', async () => {
  running = ['codex', 'codex', 'claude'].map((agent, i) => ({ pane_id: `w1:p${i}`, tab_id: 't', workspace_id: 'w1', agent, agent_status: 'idle', cwd: '/x' }));
  await fleet.get('local').refresh();
  assert.equal((await start('default', '/srv/shop')).kind, 'codex');
});
