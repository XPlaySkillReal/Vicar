// The `vicar` command the orchestrator agent runs: argument parsing, the
// token-protected endpoint it talks to, and the local command Vicar installs.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { tempDir } from './helpers.js';

const dir = tempDir();
process.env.VICAR_DATA_DIR = path.join(dir, 'data');
process.env.VICAR_BRAIN_DIR = path.join(dir, 'brain');

const { parseCli, runCli } = await import('../src/orchestrator/cli.js');
const { ToolBridge } = await import('../src/orchestrator/bridge.js');
const { LocalHost } = await import('../src/orchestrator/hosts.js');
const { instructions } = await import('../src/orchestrator/prompt.js');
const { Tasks } = await import('../src/orchestrator/tasks.js');
const { brief, clip } = await import('../web/js/brief.js');
const { harnessArgs, harnessFiles, splitArgs, AGENT_KINDS } = await import('../src/orchestrator/harnesses.js');

test('parsing: positionals, flags, free text and stdin', () => {
  assert.deepEqual(parseCli(['sessions', '--machine', 'box', '--all']).args, { machine: 'box', include_shells: true });
  assert.equal(parseCli(['sessions']).tool, 'list_sessions');
  assert.deepEqual(parseCli(['read', 'local/w1:p1', '--lines=40']).args, { session: 'local/w1:p1', lines: 40 });
  // Free text keeps unknown --options, quotes are the shell's business.
  const send = parseCli(['send', 'local/w1:p1', 'fix', 'the', '--verbose', 'flag']);
  assert.equal(send.tool, 'send_prompt');
  assert.deepEqual(send.args, { session: 'local/w1:p1', text: 'fix the --verbose flag' });
  // "-" reads the text from stdin (a heredoc).
  assert.deepEqual(parseCli(['send', 'x', '-'], 'line one\nline two').args, { session: 'x', text: 'line one\nline two' });
  // "--" ends the options.
  assert.equal(parseCli(['send', 'x', '--', '--all']).args.text, '--all');
  assert.deepEqual(parseCli(['start', 'codex', '/srv/app', '--name', 'api', '--prompt', 'run the tests']).args, {
    kind: 'codex',
    cwd: '/srv/app',
    name: 'api',
    prompt: 'run the tests',
  });
  assert.deepEqual(parseCli(['answer', 'x', '2']).args, { session: 'x', option: 2 });
  assert.deepEqual(parseCli(['answer', 'x', '--keys', 'down enter', '--summary', 'chose yes']).args, { session: 'x', keys: ['down', 'enter'], summary: 'chose yes' });
  assert.throws(() => parseCli(['answer', 'x', 'yes']), /"yes" is not a number/);
  assert.deepEqual(parseCli(['remember', 'rule', 'always', 'run', 'tests']).args, { kind: 'rule', text: 'always run tests' });
  assert.equal(parseCli(['help']).command, 'help');
  assert.equal(parseCli([]).command, 'help');

  assert.throws(() => parseCli(['bogus']), /Unknown command "bogus"/);
  assert.throws(() => parseCli(['sessions', '--nope']), /Unknown option --nope/);
  assert.throws(() => parseCli(['read', 'x', '--lines', 'many']), /needs a number/);
  assert.throws(() => parseCli(['machines', 'extra']), /Too many arguments/);
  assert.throws(() => parseCli(['remember', 'always run tests']), /needs the kind first/);
});

test('running: say, submit, tools and errors', async () => {
  const calls = [];
  const ctx = {
    runTool: async (name, args) => {
      calls.push([name, args]);
      return { ok: true, text: `ran ${name}` };
    },
    say: (text) => `said ${text}`,
    submit: (text) => `got ${text.length}`,
  };
  assert.deepEqual(await runCli(['say', 'All', 'done.'], undefined, ctx), { ok: true, text: 'said All done.' });
  assert.equal((await runCli(['say'], undefined, ctx)).ok, false);
  assert.deepEqual(await runCli(['submit', '-'], '{"ops":[]}', ctx), { ok: true, text: 'got 10' });
  assert.deepEqual(await runCli(['read', 'local/w1:p1'], undefined, ctx), { ok: true, text: 'ran read_session' });
  assert.deepEqual(calls, [['read_session', { session: 'local/w1:p1' }]]);
  const bad = await runCli(['read', 'x', '--lines', 'lots'], undefined, ctx);
  assert.equal(bad.ok, false);
  assert.match(bad.text, /needs a number/);
  assert.equal(calls.length, 1);
  assert.match((await runCli(['help'], undefined, ctx)).text, /vicar say/);
});

test('say takes a short version for the overview', async () => {
  const { args } = parseCli(['say', 'All done.', '--card', 't_a **Done** | 2 tests red', '--card=t_b ok']);
  assert.deepEqual(args, { text: 'All done.', cards: ['t_a **Done** | 2 tests red', 't_b ok'] });
  const tasks = new Tasks(path.join(process.env.VICAR_DATA_DIR, 'brief.json'));
  const t = tasks.create({ sessionId: 's', sessionLabel: 's', text: 'x' });
  tasks.setBrief(t.id, '**Done** | - 2 tests red |');
  tasks.setBrief('t_none', 'x');
  assert.equal(t.brief, '- **Done**\n- 2 tests red');
});

test('ask needs one short question and a reason', async () => {
  const asked = [];
  const ctx = { ask: (q) => (asked.push(q), { ok: true, text: 'Asked.' }) };
  const ask = (...args) => runCli(['ask', ...args], undefined, ctx);
  assert.equal((await ask('Which shop?', '--option', 'The old one', '--option=The  new one', '--why', 'It gets deleted.')).ok, true);
  assert.deepEqual(asked, [{ text: 'Which shop?', options: ['The old one', 'The new one'], why: 'It gets deleted.' }]);
  assert.match((await ask('Which shop?')).text, /^Not asked: .*--why/);
  assert.match((await ask('--why', 'x')).text, /no question/);
  assert.match((await ask('x'.repeat(301), '--why', 'x')).text, /too long/);
  assert.match((await ask('A?', '--why', 'x', '--option', 'only one')).text, /two to four/);
  assert.match((await ask('A?', '--why', 'x', ...['a', 'b', 'c', 'd', 'e'].flatMap((o) => ['--option', o]))).text, /two to four/);
  assert.equal(asked.length, 1);
  // Not while you are away: a plan cannot ask.
  assert.throws(() => parseCli(['plan', '--in', '2h', '--', 'ask', 'x?', '--why', 'y']), /A plan can run/);
});

test('an answer in short: its start and three points, bold ones first', () => {
  const long = brief(`# Report\n\nThe shop is fixed. ${'More words here. '.repeat(20)}\n\n- one\n- two\n- **three**\n- four\n\n\`\`\`\n- code\n\`\`\`\n\nEnd.`);
  assert.match(long, /^The shop is fixed\./);
  assert.ok(long.length < 260);
  assert.match(long, /\n\n- one\n- two\n- \*\*three\*\*$/);
  assert.equal(clip(`a **${'word '.repeat(30)}** b`, 40).split('**').length, 3);
  assert.equal(brief(undefined), '');
});

test('harness start options', () => {
  assert.deepEqual(splitArgs(`--model haiku --name "two words" 'x y'`), ['--model', 'haiku', '--name', 'two words', 'x y']);
  const claude = harnessArgs('claude', '/b/vicar', '--model haiku');
  assert.deepEqual(claude.slice(0, 5), ['--allowedTools', 'Bash(/b/vicar:*)', '--tools=Bash,Read', '--strict-mcp-config', '--settings']);
  assert.deepEqual(claude.slice(6), ['--model', 'haiku']);
  // Saying something ends the turn, without another model call.
  const [{ hooks }] = JSON.parse(claude[5]).hooks.PostToolUse;
  assert.deepEqual(hooks.map((h) => h.if), ['Bash(/b/vicar say:*)', 'Bash(/b/vicar ask:*)', 'Bash(/b/vicar submit:*)']);
  assert.ok(harnessArgs('codex', '/b/vicar').includes('workspace-write'));
  assert.deepEqual(harnessArgs('opencode', '/b/vicar'), []);
  assert.deepEqual(harnessArgs('copilot', '/b/vicar'), ['--allow-tool', 'shell(/b/vicar:*)']);
  assert.deepEqual(harnessArgs('qwen', '/b/vicar'), ['--allowed-tools', 'Bash(/b/vicar)', 'Bash(/b/vicar *)']);
  const agy = harnessArgs('agy', '/b/vicar');
  assert.equal(agy[0], '--settings');
  assert.deepEqual(JSON.parse(agy[1]), { permissions: { allow: ['command(/b/vicar)'] } });
  // Settings files only pre-approve the vicar command.
  const oc = JSON.parse(harnessFiles('opencode', '/b/vicar')['opencode.json']);
  assert.deepEqual(oc.permission.bash, { '*': 'ask', '/b/vicar': 'allow', '/b/vicar *': 'allow' });
  assert.ok(harnessFiles('cursor', '/b/vicar')['.cursor/cli.json'].includes('Shell(/b/vicar)'));
  for (const kind of AGENT_KINDS) {
    for (const content of Object.values(harnessFiles(kind, '/b/vicar'))) JSON.parse(content);
  }
  assert.deepEqual(harnessFiles('pi', '/b/vicar'), {});
  // Gemini CLI is not offered.
  assert.ok(!AGENT_KINDS.includes('gemini'));
  assert.ok(['agy', 'copilot', 'cursor', 'qwen', 'kiro', 'letta', 'qodercli', 'devin', 'hermes', 'omp'].every((k) => AGENT_KINDS.includes(k)));
});

test('the installed vicar command reaches Vicar with its token, and only with it', async () => {
  const seen = [];
  const turns = [];
  const bridge = new ToolBridge({
    cli: async (argv, stdin, turn) => {
      seen.push({ argv, stdin });
      turns.push(turn);
      if (argv[0] === 'fail') return { ok: false, text: 'nope' };
      return { ok: true, text: `ok: ${argv.join(' ')}` };
    },
  });
  const host = new LocalHost();
  const token = bridge.issueToken();
  try {
    const { dir, cli } = await host.install({
      bridge,
      token,
      instructions: (c) => instructions({ cli: c, language: 'German' }),
      files: (c) => harnessFiles('cursor', c),
    });
    assert.ok(fs.readFileSync(path.join(dir, '.cursor', 'cli.json'), 'utf8').includes(`Shell(${cli})`));
    assert.equal(dir, process.env.VICAR_BRAIN_DIR);
    assert.equal(cli, path.join(dir, 'vicar'));

    // Instructions for every harness, the token only in a private file.
    const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    assert.match(agents, new RegExp(`${cli.replace(/[/.]/g, '\\$&')} say`));
    assert.match(agents, /German/);
    assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
    assert.equal(fs.readFileSync(path.join(dir, 'GEMINI.md'), 'utf8'), '@AGENTS.md\n');
    assert.ok(!agents.includes(token));
    assert.ok(!fs.readFileSync(cli, 'utf8').includes(token));
    assert.equal(fs.statSync(path.join(dir, '.vicar-cli.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(cli).mode & 0o777, 0o700);

    const run = (args, input) =>
      new Promise((resolve) => {
        const child = execFile(cli, args, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
        child.stdin.end(input ?? '');
      });
    const r = await run(['send', 'local/w1:p1', "it's done"]);
    assert.deepEqual(r, { code: 0, stdout: "ok: send local/w1:p1 it's done\n", stderr: '' });
    assert.deepEqual(seen.at(-1).argv, ['send', 'local/w1:p1', "it's done"]);

    await run(['say', '-'], 'from a heredoc\nsecond line');
    assert.deepEqual(seen.at(-1), { argv: ['say', '-'], stdin: 'from a heredoc\nsecond line' });

    assert.equal((await run(['fail'])).code, 1);

    // The next turn gets a token of its own; a command still counts for the one it was started in.
    const turn = { item: { kind: 'user' } };
    await host.writeToken({ bridge, token: bridge.issueToken(turn) });
    await run(['machines']);
    assert.equal(turns.at(-1), turn);
    await host.writeToken({ bridge, token });
    await run(['machines']);
    assert.equal(turns.at(-1), null);
    seen.splice(3);

    // A revoked token is refused.
    bridge.revokeToken(token);
    const denied = await run(['sessions']);
    assert.equal(denied.code, 1);
    assert.equal(seen.length, 3);
  } finally {
    bridge.stop();
  }
});

test('the endpoint accepts JSON and form posts, nothing else', async () => {
  const bridge = new ToolBridge({ cli: async (argv, stdin) => ({ ok: true, text: JSON.stringify({ argv, stdin }) }) });
  const port = await bridge.httpPort();
  const token = bridge.issueToken();
  const url = `http://127.0.0.1:${port}/cli`;
  try {
    const json = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ argv: ['machines'] }) });
    assert.equal(json.status, 200);
    assert.deepEqual(JSON.parse(await json.text()), { argv: ['machines'] });

    const form = new URLSearchParams();
    form.append('v', '1');
    form.append('arg', 'send');
    form.append('arg', 'x');
    form.append('arg', '-');
    form.append('stdin', 'a & b = c');
    const posted = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
    assert.equal(posted.status, 200);
    assert.deepEqual(JSON.parse(await posted.text()), { argv: ['send', 'x', '-'], stdin: 'a & b = c' });

    assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetch(url, { method: 'POST', headers: { authorization: 'Bearer wrong' }, body: '{}' })).status, 401);
    assert.equal((await fetch(url.replace('/cli', '/other'), { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' })).status, 404);
  } finally {
    bridge.stop();
  }
});

test('vicar later queues a prompt as a task', async () => {
  const { ToolRunner } = await import('../src/orchestrator/tools.js');
  const queued = [];
  const runner = new ToolRunner({
    settings: { get: () => ({ orchestrator: {} }) },
    fleet: { resolve: () => ({ session: { id: 'local/w1:p1', agent: 'claude', machine: 'dev' } }) },
    later: { add: (...a) => queued.push(a) },
  });
  const res = await runCli(['later', 'api', 'then', 'test', 'it'], undefined, { runTool: (n, a) => runner.run(n, a) });
  assert.equal(res.ok, true, res.text);
  assert.deepEqual(queued, [['local/w1:p1', 'then test it', { task: true }]]);
});
