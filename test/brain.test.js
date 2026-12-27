// The orchestrator agent in herdr: a fake herdr plays the agent (it runs the
// installed `vicar` command like a real agent would), and the real Fleet,
// Orchestrator and tools drive it.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { tempDir, fakeHerdr } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = path.join(dir, 'data');
process.env.VICAR_BRAIN_DIR = path.join(dir, 'brain');
process.env.VICAR_HERDR_SOCKET = path.join(dir, 'herdr.sock');

const { trustKeys, extractReply } = await import('../src/orchestrator/brain.js');
const { Settings } = await import('../src/config.js');
const { Fleet } = await import('../src/herdr/fleet.js');
const { Tasks } = await import('../src/orchestrator/tasks.js');
const { Orchestrator, parseJsonLoose } = await import('../src/orchestrator/orchestrator.js');

test('trust questions: pick "yes" for our own folder, nothing else', () => {
  const brain = '/home/me/.cache/vicar/brain';
  const claude = ['Accessing workspace:', '', ` ${brain}`, '', ' Is this a project you created or one you trust?', '', ' ❯ No, exit', '   Yes, I trust this folder', '', ' enter to confirm'].join('\n');
  assert.deepEqual(trustKeys(claude, brain), ['down', 'enter']);
  const codex = [`> You are in ${brain}`, '', '  Do you trust the contents of this directory?', '', '› 1. Yes, continue', '  2. No, quit'].join('\n');
  assert.deepEqual(trustKeys(codex, brain), ['enter']);
  const qwen = ['Do you trust this folder?', '', '● 1. Trust folder (brain)', '  2. Trust parent folder (vicar)', "  3. Don't trust (esc)"].join('\n');
  assert.deepEqual(trustKeys(qwen, brain), ['enter']);
  const agy = ['Accessing workspace:', brain, 'Do you trust the contents of this project?', '> Yes, I trust this folder', '  No, exit', '  ↑/↓ Navigate · enter Confirm'].join('\n');
  assert.deepEqual(trustKeys(agy, brain), ['enter']);
  // Not a trust question, or about another folder: hands off.
  assert.equal(trustKeys(' Allow rm -rf build?\n ❯ Yes\n   No', brain), null);
  assert.equal(trustKeys(' Do you trust /srv/other?\n ❯ No, exit\n   Yes, I trust it', brain), null);
});

test('an agent Vicar starts in a folder: its trust question gets a yes, other startup screens do not', async () => {
  const { readyAfterTrust } = await import('../src/orchestrator/launch.js');
  const home = '/root';
  const trustScreen = ['Accessing workspace:', '', ` ${home}`, '', ' Is this a project you created or one you trust?', ' This is your home folder, so Yes lasts for this session only.', '', ' ❯ No, exit', '   Yes, I trust this folder', '', ' enter to confirm'].join('\n');
  const signIn = [' Select login method:', ' ❯ 1. Claude account with subscription', '   2. Anthropic Console account'].join('\n');
  const fakeMachine = (screens) => {
    const sent = [];
    let screen = screens.shift();
    return {
      sent,
      async call(method, params) {
        if (method === 'agent.get') return { agent: { agent_status: screen ? 'blocked' : 'idle' } };
        if (method === 'agent.read') return { read: { text: screen ?? '' } };
        if (method === 'agent.send_keys') {
          sent.push(params.keys);
          screen = screens.shift();
          return {};
        }
        throw new Error(`unexpected ${method}`);
      },
    };
  };
  const m1 = fakeMachine([trustScreen]);
  assert.equal(await readyAfterTrust(m1, 'w1:p1', 'claude', home, { timeoutMs: 5000 }), 'idle');
  assert.deepEqual(m1.sent, [['down', 'enter']]);
  const m2 = fakeMachine([signIn]);
  assert.equal(await readyAfterTrust(m2, 'w1:p1', 'claude', home, { timeoutMs: 5000 }), 'blocked', 'a sign-in stays for the user');
  assert.deepEqual(m2.sent, []);
});

test('reading an answer from the screen when the agent did not use vicar say', () => {
  const before = ['  ┃  earlier answer', '', '  ┃  Build · Model · 3.0s', '  ╹▀▀▀▀', '   /x/brain    16.0K (8%)  ctrl+p commands'].join('\n');
  const after = [
    '  ┃  earlier answer',
    '',
    '  ┃  [Vicar] User: how many?',
    '',
    '     + Thought: 200ms',
    '  ┃  $ /x/brain/vicar send local/w1:p1 "count them"',
    '  ┃  Sent.',
    '',
    '     I asked the docs agent to count the files.',
    '     ▣  Build · Model · 11.8s',
    '',
    '  ┃  Build · Model · 3.0s',
    '  ╹▀▀▀▀',
    '   /x/brain    18.8K (9%)  ctrl+p commands',
  ].join('\n');
  assert.equal(extractReply(before, after, '[Vicar] User: how many?'), 'I asked the docs agent to count the files.');
  assert.equal(extractReply(before, before), '');
  assert.deepEqual(parseJsonLoose('```json\n{"ops":[]}\n```'), { ops: [] });
  assert.deepEqual(parseJsonLoose('Here you go: {"a":1} done'), { a: 1 });
  assert.equal(parseJsonLoose('no json'), null);
});

test("an orchestrator at its usage limit: neither its status line nor Vicar's own message is its answer", () => {
  const sent = '[Vicar event] Claude Code shop on dev (session local/w1:p1) shows: "Usage limit reached · limit resets 2:50pm". Tell the user in one sentence what this means for its work.';
  const screen = (...lines) => ['● Hello.', '', ...lines, '─'.repeat(60), '❯', '─'.repeat(60), '  ? for shortcuts'].join('\n');
  const before = screen();
  const limit = '∷ Usage limit reached again · set to continue automatically at 2:50pm';
  const echo = ['❯ [Vicar event] Claude Code shop on dev (session local/w1:p1) shows: "Usage', '  limit reached · limit resets 2:50pm". Tell the user in one sentence what', '  this means for its work.', ''];
  assert.equal(extractReply(before, screen(...echo), sent), '');
  assert.equal(extractReply(before, screen(...echo, limit), sent), '');
  assert.equal(extractReply(before, screen('  2:50pm". Tell', '', limit), sent), '');
  assert.equal(extractReply(before, screen(...echo, '● The shop agent waits until ten to three.', '', limit), sent), 'The shop agent waits until ten to three.');
});

test('at its usage limit the orchestrator says so once, then events are only shown until it answers again', async () => {
  const o = new Orchestrator({ settings: { get: () => ({ language: 'en', orchestrator: {} }) }, fleet: { setHidden() {}, get: () => null, list: () => [], sessions: () => [] }, tasks: {} });
  const turns = [];
  let limited = true;
  o.buildContent = (item) => item.text;
  o.placeFiles = async () => '';
  Object.assign(o.brain, {
    ensure: async () => {},
    turnCount: () => 1,
    turn: async ({ content }) => {
      turns.push(content);
      if (limited) throw Object.assign(new Error('at its limit'), { code: 'limited' });
    },
  });
  const idle = async () => {
    await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 200 && (o.busy || o.queue.length); i++) await new Promise((r) => setTimeout(r, 5));
  };
  o.notify('[Vicar event] one', { label: 'one' });
  await idle();
  assert.equal(o.canReport(), false);
  o.notify('[Vicar event] two', { label: 'two' });
  assert.equal(await o.reflect({}), null);
  await idle();
  assert.deepEqual(turns, ['[Vicar event] one']);
  assert.deepEqual(o.transcript.filter((e) => e.role === 'event').map((e) => e.text), ['one', 'two']);
  assert.equal(o.transcript.filter((e) => e.state === 'error').length, 1);
  // What you write is always tried.
  limited = false;
  await o.runTurn({ kind: 'user', text: 'hello', source: 'text' });
  assert.equal(o.canReport(), true);
});

test('the conversation is still there after a restart; an answer it cut off counts as stopped', () => {
  const file = path.join(dir, 'transcript.json');
  const make = () => new Orchestrator({ settings: { get: () => ({ language: 'en', orchestrator: {} }) }, fleet: { setHidden() {} }, tasks: {}, file });
  const first = make();
  first.addEntry({ role: 'user', text: 'hello' });
  first.addEntry({ role: 'assistant', text: 'Hi', state: 'done' });
  first.addEntry({ role: 'assistant', text: 'I am just', state: 'streaming' });
  first.stop();
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
  assert.deepEqual(make().transcript.map((e) => [e.text, e.state]), [['hello', undefined], ['Hi', 'done'], ['I am just', 'cancelled']]);
  fs.writeFileSync(file, 'not json');
  assert.deepEqual(make().transcript, []);
});

/** A herdr with one worker agent; started agents act through their `vicar` command. */
function herdrWorld() {
  const world = {
    workspaces: [{ workspace_id: 'w1', label: 'api', agent_status: 'idle' }],
    tabs: [],
    panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', cwd: '/srv/api' }],
    agents: [{ pane_id: 'w1:p1', workspace_id: 'w1', name: 'api', agent: 'codex', agent_status: 'idle', cwd: '/srv/api' }],
    started: [],
    prompts: [],
    keys: [],
    screen: new Map(),
  };
  const agent = (target) => world.agents.find((a) => a.pane_id === target || a.name === target);
  const vicar = (a, args, input) =>
    new Promise((resolve) => {
      const child = execFile(path.join(a.cwd, 'vicar'), args, (err, stdout) => resolve(stdout));
      child.stdin.end(input ?? '');
    });
  world.handlers = {
    ping: () => ({ type: 'pong', version: '0.9.5', protocol: 22 }),
    'session.snapshot': () => ({ snapshot: { workspaces: world.workspaces, tabs: world.tabs, panes: world.panes, agents: world.agents } }),
    'workspace.create': ({ cwd, label }) => {
      const n = world.workspaces.length + 1;
      world.workspaces.push({ workspace_id: `w${n}`, label, agent_status: 'idle' });
      world.panes.push({ pane_id: `w${n}:p1`, workspace_id: `w${n}`, tab_id: `w${n}:t1`, cwd });
      return { workspace: { workspace_id: `w${n}` }, root_pane: { pane_id: `w${n}:p1` } };
    },
    'agent.start': ({ name, kind, pane_id, args }) => {
      const pane = world.panes.find((p) => p.pane_id === pane_id);
      if (kind === 'cursor') {
        // Not installed: the shell complains, no agent shows up.
        world.screen.set(pane_id, '$ cursor-agent\nbash: cursor-agent: command not found\n$ ');
        return { type: 'agent_started', agent: { name, pane_id, launch_pending: true } };
      }
      const a = { pane_id, workspace_id: pane.workspace_id, name, agent: kind, agent_status: 'blocked', cwd: pane.cwd };
      world.agents.push(a);
      world.started.push({ name, kind, args });
      world.screen.set(pane_id, `Accessing workspace:\n\n ${pane.cwd}\n\n Do you trust this folder?\n\n ❯ No, exit\n   Yes, I trust this folder\n`);
      return { type: 'agent_started', agent: { ...a, launch_pending: true } };
    },
    'tab.create': ({ workspace_id, cwd }) => {
      const n = world.panes.filter((p) => p.workspace_id === workspace_id).length + 1;
      const pane_id = `${workspace_id}:p${n}x`;
      world.panes.push({ pane_id, workspace_id, tab_id: `${workspace_id}:t${n}`, cwd });
      return { tab: {}, root_pane: { pane_id } };
    },
    'agent.get': ({ target }) => ({ agent: agent(target) }),
    'agent.read': ({ target }) => ({ read: { text: world.screen.get(agent(target)?.pane_id) ?? '' } }),
    'pane.read': ({ pane_id }) => ({ read: { text: world.screen.get(pane_id) ?? '' } }),
    'agent.send_keys': ({ target, keys }) => {
      world.keys.push(keys);
      const a = agent(target);
      if (a.agent_status === 'blocked' && keys.join(' ') === 'down enter') {
        a.agent_status = 'idle';
        world.screen.set(a.pane_id, '> ');
      }
      return { type: 'ok' };
    },
    'agent.prompt': async ({ target, text }) => {
      const a = agent(target);
      world.prompts.push({ target: a.pane_id, text });
      if (a.name === 'vicar') {
        if (text.includes('[Vicar maintenance]')) {
          await vicar(a, ['submit', '-'], '```json\n{"ops":[{"op":"noop"}]}\n```');
        } else if (text.includes('needs approval')) {
          // Stops at a permission question; the user answers it in the terminal.
          a.agent_status = 'blocked';
          setTimeout(async () => {
            await vicar(a, ['say', 'Approved and done.']);
            a.agent_status = 'idle';
          }, 1200);
          return { type: 'agent_prompted', agent: { ...a } };
        } else if (text.includes('stay quiet')) {
          world.screen.set(a.pane_id, `> ${text}\n\nThe api agent looks fine.\n\n> `);
        } else if (text.includes('what runs')) {
          const list = await vicar(a, ['sessions']);
          await vicar(a, ['say', `I see: ${list.trim().split(' | ')[1]}`]);
        } else {
          await vicar(a, ['say', 'Hello', 'from', 'the', 'agent.']);
        }
      }
      return { type: 'agent_prompted', agent: { ...a, agent_status: 'idle' } };
    },
    'pane.close': ({ pane_id }) => {
      world.panes = world.panes.filter((p) => p.pane_id !== pane_id);
      world.agents = world.agents.filter((x) => x.pane_id !== pane_id);
      return { type: 'ok' };
    },
  };
  return world;
}

test('the orchestrator runs as an agent in herdr and acts through vicar', async () => {
  const world = herdrWorld();
  const herdr = await fakeHerdr(process.env.VICAR_HERDR_SOCKET, world.handlers);
  const settings = new Settings(path.join(dir, 'settings.json'));
  settings.update({ orchestrator: { agent: 'claude', args: '--model haiku', language: 'German' } });
  const vault = Object.assign(new EventEmitter(), { unlocked: false });
  const fleet = new Fleet({ vault });
  fleet.start();
  const orchestrator = new Orchestrator({ settings, fleet, tasks: new Tasks() });
  let again = null;
  const nextDone = () => new Promise((resolve) => orchestrator.once('transcript.done', resolve));
  try {
    for (let i = 0; i < 50 && fleet.get('local')?.status !== 'online'; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(fleet.get('local').status, 'online');

    // First message: the agent is started in a "Vicar" workspace, its folder
    // question answered, and the message sent with the primer and a snapshot.
    let done = nextDone();
    orchestrator.say('hello');
    let result = await done;
    assert.equal(result.state, 'done', result.error);
    assert.equal(result.text, 'Hello from the agent.');
    assert.equal(world.started.length, 1);
    assert.equal(world.started[0].name, 'vicar');
    assert.equal(world.started[0].kind, 'claude');
    assert.deepEqual(world.started[0].args.slice(0, 2), ['--allowedTools', `Bash(${path.join(process.env.VICAR_BRAIN_DIR, 'vicar')}:*)`]);
    assert.deepEqual(world.started[0].args.slice(-2), ['--model', 'haiku']);
    assert.ok(world.workspaces.some((w) => w.label === 'Vicar'));
    assert.deepEqual(world.keys[0], ['down', 'enter']);
    const first = world.prompts.at(-1).text;
    assert.match(first, /AGENTS\.md/);
    assert.match(first, /Snapshot/);
    assert.match(first, /User: hello/);
    assert.equal(orchestrator.publicState().brain, `Claude Code on ${fleet.get('local').label}`);

    // The orchestrator's own pane is not one of the user's sessions.
    const brainPane = orchestrator.publicState().brainSession.split('/')[1];
    assert.deepEqual(fleet.sessions().map((s) => s.id), ['local/w1:p1']);
    assert.equal(fleet.sessions({ includeHidden: true }).length, 2);
    const panes = fleet.tree()[0].workspaces.flatMap((w) => w.panes);
    assert.equal(panes.find((p) => p.paneId === brainPane).orchestrator, true);
    assert.throws(() => fleet.resolve('vicar'), /No agent session/);

    // Next message: no primer, no repeated snapshot; tools show up in the transcript.
    done = nextDone();
    orchestrator.say('what runs here?');
    result = await done;
    assert.equal(result.text, 'I see: codex "api"');
    const second = world.prompts.at(-1).text;
    assert.doesNotMatch(second, /AGENTS\.md|Snapshot/);
    assert.match(second, /User: what runs here\?/);
    const entry = orchestrator.transcript.find((e) => e.id === result.id);
    assert.deepEqual(entry.tools.map((t) => [t.name, t.state]), [['list_sessions', 'ok']]);

    // A command of that turn that comes late: it speaks for itself, with no turn's rights.
    const old = orchestrator.brain.oldToken;
    assert.notEqual(old, orchestrator.brain.token);
    const kinds = [];
    const { run } = orchestrator.runner;
    orchestrator.runner.run = (name, args, hooks) => (kinds.push(hooks.turnKind), run.call(orchestrator.runner, name, args, hooks));
    const conf = JSON.parse(fs.readFileSync(path.join(process.env.VICAR_BRAIN_DIR, '.vicar-cli.json'), 'utf8'));
    const late = (token) => fetch(conf.url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ argv: ['sessions'] }) });
    done = nextDone();
    orchestrator.say('what runs now?');
    while (orchestrator.brain.oldToken === old) await new Promise((r) => setTimeout(r, 5));
    await late(orchestrator.brain.oldToken);
    await done;
    assert.deepEqual(kinds.sort(), ['user', undefined]);
    assert.equal((await late(old)).status, 401);
    orchestrator.runner.run = run;

    // No `vicar say`: the answer is read from the screen.
    done = nextDone();
    orchestrator.say('stay quiet and look at api');
    result = await done;
    assert.equal(result.text, 'The api agent looks fine.');

    // The agent stops at a question of its own: Vicar tells the user and keeps the turn open.
    done = nextDone();
    const waiting = [];
    orchestrator.on('state', (st) => waiting.push(st.brainWaiting));
    orchestrator.say('this needs approval');
    result = await done;
    assert.equal(result.state, 'done');
    assert.match(result.text, /^I need your OK before I can go on\..* Approved and done\.$/);
    assert.ok(waiting.includes(true));
    assert.equal(orchestrator.publicState().brainWaiting, false);

    // Background reflection: a maintenance message, answered with `vicar submit`.
    const before = orchestrator.transcript.length;
    const json = await orchestrator.reflect({ system: 'Reflect.', prompt: 'Recent turns: none', schema: { type: 'object' } });
    assert.deepEqual(json, { ops: [{ op: 'noop' }] });
    assert.equal(orchestrator.transcript.length, before);
    assert.match(world.prompts.at(-1).text, /vicar submit -/);

    // The agent survives a Vicar restart: a new orchestrator adopts it.
    orchestrator.stop();
    again = new Orchestrator({ settings, fleet, tasks: new Tasks() });
    await again.brain.ensure();
    assert.equal(again.brain.sessionId(), `local/${brainPane}`);
    assert.equal(world.started.length, 1);
    again.stop();

    // Switching to an agent that is not installed: a clear error, and nothing
    // pretends to run.
    settings.update({ orchestrator: { agent: 'cursor' } });
    await assert.rejects(again.brain.ensure(), /Cursor CLI is not installed/);
    assert.equal(again.brain.state, null);
    assert.ok(!world.agents.some((a) => a.name === 'vicar'));

    // Back to Claude; "New conversation" closes the pane again.
    settings.update({ orchestrator: { agent: 'claude' } });
    await again.brain.ensure();
    assert.ok(world.agents.some((a) => a.name === 'vicar'));
    await again.brain.reset();
    assert.ok(!world.agents.some((a) => a.name === 'vicar'));
  } finally {
    orchestrator.stop();
    again?.stop();
    fleet.stop?.();
    for (const m of fleet.list()) m.stop?.();
    await herdr.close();
  }
});
