// Stand-ins for `codex app-server`, `agy acp` and `opencode serve`: they speak
// the same protocols, with messages as the real programs sent them. What
// happens is in the prompt. Everything they are told goes to $FAKE_LOG.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Puts them on a PATH of their own; returns the folder. */
export function installFakes(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['codex', 'agy', 'opencode']) {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(import.meta.url)}" ${name} "$@"\n`, { mode: 0o755 });
  }
  return dir;
}

const note = (what) => fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(what)}\n`);

function rpc(methods) {
  let buf = '';
  let seq = 100;
  const waiting = new Map();
  const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
  process.stdin.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      const m = JSON.parse(buf.slice(0, i));
      if (!m.method) {
        note({ reply: m.result ?? m.error });
        waiting.get(m.id)?.(m.result);
        continue;
      }
      note({ method: m.method, params: m.params });
      (async () => (await methods[m.method]?.(m.params)) ?? {})().then((result) => m.id !== undefined && send({ id: m.id, result }), (err) => send({ id: m.id, error: { code: -1, message: err.message } }));
    }
  });
  process.stdin.on('end', () => process.exit());
  return { notify: (method, params) => send({ method, params }), ask: (method, params) => new Promise((r) => (waiting.set(++seq, r), send({ id: seq, method, params }))) };
}

function codex(args) {
  if (args[0] === 'login') return console.log('Logged in using ChatGPT');
  if (args[0] === 'exec') {
    const at = (flag) => args[args.indexOf(flag) + 1];
    note({ exec: args, schema: JSON.parse(fs.readFileSync(at('--output-schema'), 'utf8')), input: fs.readFileSync(0, 'utf8') });
    return fs.writeFileSync(at('--output-last-message'), '{"title":"Short","note":null}');
  }
  const threadId = 'th-1';
  let turn = 0;
  const totals = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
  const limits = { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1900000000 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1900500000 }, planType: 'plus' };
  const { notify, ask } = rpc({
    initialize: () => ({}),
    'model/list': () => ({ data: [{ model: 'gpt-b', displayName: 'B', description: 'Small', hidden: false, isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }, { model: 'gpt-a', displayName: 'A', description: 'Large', hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }, { model: 'gpt-x', hidden: true }] }),
    'account/rateLimits/read': () => ({ rateLimits: limits, rateLimitResetCredits: { availableCount: 2 } }),
    'account/read': () => ({ requiresOpenaiAuth: true, account: { type: 'chatgpt', email: 'me@example.com', planType: 'plus' } }),
    'thread/start': () => ({ thread: { id: threadId }, model: 'gpt-a' }),
    'thread/resume': (p) => {
      if (p.threadId !== threadId) throw new Error(`no rollout found for thread id ${p.threadId}`);
      return { thread: { id: threadId }, model: 'gpt-a' };
    },
    'turn/start': (p) => {
      const id = `turn-${++turn}`;
      setTimeout(() => play(id, p.input[0].text), 5);
      return { turn: { id } };
    },
    'turn/steer': (p) => {
      setTimeout(() => (say(p.expectedTurnId, 'm9', `Steered: ${p.input[0].text}`), end(p.expectedTurnId)), 5);
      return { turnId: p.expectedTurnId };
    },
    'turn/interrupt': (p) => void setTimeout(() => (p.threadId === threadId ? end(p.turnId, { status: 'interrupted' }) : notify('turn/completed', { threadId: p.threadId, turn: { id: p.turnId, status: 'interrupted' } })), 5),
    'skills/list': (p) => ({ data: [{ cwd: p.cwds[0], errors: [], skills: [{ name: 'tidy', description: 'Tidy up', path: '/s/tidy/SKILL.md', enabled: true }, { name: 'off', description: 'x', path: '/s/off', enabled: false }] }] }),
    'review/start': () => (setTimeout(() => (notify('turn/started', { threadId, turn: { id: 'inner', rootTurnId: 'rev' } }), say('rev', 'm1', 'Looks good'), end('rev')), 5), { turn: { id: 'rev' } }),
    'thread/goal/set': (p) => {
      const goal = { objective: p.objective ?? 'old', status: p.status };
      if (p.status === 'active') setTimeout(() => (notify('thread/goal/updated', { threadId, goal }), notify('turn/started', { threadId, turn: { id: 'g1' } }), p.objective !== 'hold' && (say('g1', 'm1', 'Reached'), end('g1'))), 5);
      return { goal };
    },
    'thread/goal/get': () => ({ goal: null }),
    'thread/compact/start': () => void setTimeout(() => (notify('turn/started', { threadId, turn: { id: 'c1' } }), item('c1', { type: 'contextCompaction', id: 'x' }), end('c1')), 5),
  });
  const item = (turnId, it, tid = threadId) => (notify('item/started', { threadId: tid, turnId, item: { ...it, status: it.status && 'inProgress' } }), notify('item/completed', { threadId: tid, turnId, item: it }));
  const say = (turnId, id, text, tid = threadId) => {
    notify('item/started', { threadId: tid, turnId, item: { type: 'agentMessage', id, text: '' } });
    notify('item/agentMessage/delta', { threadId: tid, turnId, itemId: id, delta: text.slice(0, 4) });
    notify('item/completed', { threadId: tid, turnId, item: { type: 'agentMessage', id, text } });
  };
  const end = (turnId, t = { status: 'completed' }) => {
    for (const [k, v] of Object.entries({ totalTokens: 110, inputTokens: 100, cachedInputTokens: 60, outputTokens: 10 })) totals[k] += v;
    notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: { ...totals }, last: { totalTokens: 110, inputTokens: 100, cachedInputTokens: 60, outputTokens: 10 }, modelContextWindow: 1000 } });
    notify('turn/completed', { threadId, turn: { id: turnId, ...t } });
  };
  async function play(id, text) {
    const base = { threadId, turnId: id };
    notify('turn/started', { threadId, turn: { id } });
    if (text === 'hold') return;
    if (text === 'command') {
      const command = "/bin/bash -lc 'npm test'";
      const it = { type: 'commandExecution', id: 'c', command, commandActions: [{ type: 'unknown', command: 'npm test' }], status: 'completed', aggregatedOutput: 'ok\n', exitCode: 0, durationMs: 12 };
      notify('item/started', { ...base, item: { ...it, status: 'inProgress', aggregatedOutput: null } });
      const { decision } = await ask('item/commandExecution/requestApproval', { ...base, itemId: 'c', command, reason: 'Needs the network' });
      if (decision === 'cancel') return end(id, { status: 'interrupted' });
      notify('item/completed', { ...base, item: { ...it, status: decision === 'decline' ? 'declined' : 'completed' } });
      if (decision === 'decline') return;
    }
    if (text === 'edit') {
      const it = { type: 'fileChange', id: 'f', changes: [{ path: '/p/a.js', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-old\n+new\n' }, { path: '/p/b.js', kind: { type: 'add' }, diff: 'one\ntwo\n' }], status: 'completed' };
      notify('item/started', { ...base, item: { ...it, status: 'inProgress' } });
      await ask('item/fileChange/requestApproval', { ...base, itemId: 'f' });
      notify('item/completed', { ...base, item: it });
    }
    if (text === 'question') await ask('item/tool/requestUserInput', { ...base, itemId: 'q', questions: [{ id: 'color', header: 'Color', question: 'Which color?', options: [{ label: 'Red', description: 'warm' }] }] });
    if (text === 'plan') item(id, { type: 'plan', id: 'p', text: '# The plan\n1. Go' });
    if (text === 'todos') notify('turn/plan/updated', { ...base, plan: [{ step: 'Look', status: 'completed' }, { step: 'Build', status: 'inProgress' }] });
    if (text === 'limit') return end(id, { status: 'failed', error: { message: 'You hit your usage limit', codexErrorInfo: 'usageLimitExceeded' } });
    if (text === 'subagent') {
      item(id, { type: 'collabAgentToolCall', id: 's', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['th-2'], prompt: 'Look around', model: 'gpt-b', agentsStates: {} });
      notify('turn/started', { threadId: 'th-2', turn: { id: 'st-1' } });
      say('st-1', 'm1', 'Nothing here', 'th-2');
      notify('turn/completed', { threadId: 'th-2', turn: { id: 'st-1', status: 'completed' } });
      notify('turn/started', { threadId: 'stranger', turn: { id: 'z' } });
    }
    say(id, 'm1', `Said: ${text}`);
    end(id);
  }
}

function agy(args) {
  if (args[0] === 'models') return console.log('Fetching available models...\ngemini-a-high\tGemini A (High)\ngemini-a-low\tGemini A (Low)\ngemini-b-medium\tGemini B (Medium)');
  if (args[0] === 'usage') return console.log(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '2030-01-01T00:00:00Z' }] }, { name: 'Other models', buckets: [{ id: 'other-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] }] } } }));
  note({ args });
  const sessionId = 'aaaaaaaa-1';
  const configOptions = [{ id: 'model', currentValue: 'gemini-a' }, { id: 'thought_level', currentValue: 'high' }, { id: 'mode', currentValue: 'default' }];
  let cancel = () => {};
  const update = (u) => notify('session/update', { sessionId, update: u });
  const { notify, ask } = rpc({
    initialize: () => ({ protocolVersion: 1 }),
    'session/new': () => ({ sessionId, configOptions }),
    'session/resume': (p) => {
      if (p.sessionId !== sessionId) throw new Error('unknown session');
      return { configOptions };
    },
    'session/cancel': () => void cancel(),
    async 'session/prompt'(p) {
      // Not right after session/new: in one piece with its answer the driver would not know the session yet.
      update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'goal', description: 'Until done' }, { name: 'plan', description: 'Its own way to plan', input: { hint: 'task' } }] });
      const text = p.prompt[0].text;
      const usage = { inputTokens: 100, outputTokens: 10, cachedReadTokens: 50, cachedWriteTokens: 0 };
      update({ sessionUpdate: 'usage_update', used: 500, size: 1000, _meta: { antigravity: { turnUsage: { inputTokens: 40, outputTokens: 4, cachedReadTokens: 50 } } } });
      if (text === 'hold') return new Promise((r) => (cancel = () => r({ stopReason: 'cancelled', usage })));
      if (text === 'command') {
        const call = { toolCallId: 'call_1', name: 'run_command', kind: 'execute', title: 'npm test', rawInput: { CommandLine: 'npm test', toolSummary: 'Run the tests' } };
        update({ sessionUpdate: 'tool_call', status: 'pending', ...call });
        const { outcome } = await ask('session/request_permission', { sessionId, toolCall: { toolCallId: 'call_1' }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: outcome.optionId === 'allow' ? 'completed' : 'failed', rawOutput: { output: 'Command exited with code 0.\n\nCommand output:\nok\r\n', exitCode: 0 } });
      }
      if (text === 'edit') update({ sessionUpdate: 'tool_call', toolCallId: 'call_2', name: 'edit_file', kind: 'edit', status: 'completed', title: 'a.js', rawInput: { Path: '/p/a.js' }, content: [{ type: 'diff', path: '/p/a.js', oldText: 'old', newText: 'new' }] });
      if (text === 'plan') update({ sessionUpdate: 'tool_call', toolCallId: 'call_3', name: 'write_file', kind: 'edit', status: 'completed', rawInput: { Path: '/x/implementation_plan.md', Content: '# The plan\n1. Go', ArtifactMetadata: { RequestFeedback: true } } });
      if (text === 'question') await ask('elicitation/create', { mode: 'form', message: 'Please answer', requestedSchema: { type: 'object', properties: { q1: { type: 'string', title: 'Which color?', oneOf: [{ const: '1', title: 'Red' }, { const: '2', title: 'Blue' }] }, q1_other: { type: 'string', title: 'Other' }, q2: { type: 'array', title: 'Which sizes?', items: { anyOf: [{ const: '1', title: 'S' }, { const: '2', title: 'L' }] } }, q2_other: { type: 'string', title: 'Other' } } } });
      // As agy 1.6 does it: an error is a text like any other, and the turn ends as if all were well.
      if (text.startsWith('quota')) {
        if (text !== 'quota') update({ sessionUpdate: 'agent_message_chunk', messageId: 'step-3', content: { type: 'text', text: 'I will write the file now.' } });
        update({ sessionUpdate: 'agent_message_chunk', messageId: 'step-4', content: { type: 'text', text: '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 86h9m25s.\n' } });
        if (text !== 'quota passes') return { stopReason: 'end_turn' };
      }
      if (text === 'pieces' || text === 'warns') {
        for (const part of ['\n', '⚠ Individual quota', ' reached. Resets in 1h0m0s.', ...(text === 'pieces' ? ['\n'] : [])]) update({ sessionUpdate: 'agent_message_chunk', messageId: 'step-5', content: { type: 'text', text: part } });
        return { stopReason: 'end_turn' };
      }
      for (const part of ['Said', `: ${text}`]) update({ sessionUpdate: 'agent_message_chunk', messageId: 'step-4', content: { type: 'text', text: part } });
      return { stopReason: 'end_turn', usage };
    },
  });
}

function opencode(args) {
  note({ args, password: Boolean(process.env.OPENCODE_SERVER_PASSWORD) });
  const streams = new Set();
  const emit = (type, properties) => streams.forEach((s) => s.write(`data: ${JSON.stringify({ type, properties })}\n\n`));
  const S = 'ses_1';
  const waiting = new Map();
  const ask = (type, id, more) => new Promise((r) => (waiting.set(id, r), emit(type, { id, sessionID: S, ...more })));
  let n = 0;
  const time = { created: 1, completed: 2 };
  const message = (sessionID, text) => {
    const id = `msg_${++n}`;
    const part = { id: `prt_${n}`, messageID: id, sessionID, type: 'text' };
    const info = { id, sessionID, role: 'assistant', providerID: 'free', modelID: 'm1', cost: 0.5, tokens: { input: 40, output: 9, reasoning: 1, cache: { read: 50, write: 0 } } };
    emit('message.updated', { sessionID, info: { ...info, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 1 } } });
    emit('message.part.updated', { sessionID, part: { ...part, text: '', time: { start: 1 } } });
    emit('message.part.delta', { sessionID, messageID: id, partID: part.id, field: 'text', delta: text });
    emit('message.part.updated', { sessionID, part: { ...part, text, time: { start: 1, end: 2 } } });
    for (let i = 0; i < 2; i++) emit('message.updated', { sessionID, info: { ...info, time } });
  };
  const tool = (sessionID, id, name, state) => emit('message.part.updated', { sessionID, part: { id, type: 'tool', tool: name, callID: `call_${id}`, messageID: 'msg_t', sessionID, state } });
  const idle = (sessionID = S) => (emit('session.status', { sessionID, status: { type: 'idle' } }), emit('session.idle', { sessionID }));
  async function play(text, agent) {
    emit('session.status', { sessionID: S, status: { type: 'busy' } });
    emit('message.updated', { sessionID: S, info: { id: 'msg_u', sessionID: S, role: 'user', time } });
    emit('message.part.updated', { sessionID: S, part: { id: 'prt_u', messageID: 'msg_u', sessionID: S, type: 'text', text } });
    if (text === 'hold') return;
    if (text === 'command') {
      const input = { command: 'npm test' };
      tool(S, 't1', 'bash', { status: 'running', input });
      const { reply } = await ask('permission.asked', 'per_1', { permission: 'bash', patterns: ['npm test'], metadata: {}, always: ['npm *'], tool: { callID: 'call_t1' } });
      tool(S, 't1', 'bash', reply === 'reject' ? { status: 'error', input, error: 'rejected' } : { status: 'completed', input, output: 'ok\n', metadata: {}, time: { start: 1, end: 2 } });
    }
    if (text === 'edit') tool(S, 't2', 'edit', { status: 'completed', input: { filePath: '/p/a.js', oldString: 'old', newString: 'new' }, output: 'fine', metadata: { diff: 'Index: /p/a.js\n===================\n--- /p/a.js\n+++ /p/a.js\n@@ -1,1 +1,1 @@\n-old\n+new\n' } });
    if (text === 'question') await ask('question.asked', 'que_1', { questions: [{ question: 'Which color?', header: 'Color', options: [{ label: 'Red', description: '' }], custom: true }] });
    if (text === 'todos') emit('todo.updated', { sessionID: S, todos: [{ content: 'Look', status: 'completed' }, { content: 'Build', status: 'in_progress' }] });
    if (text === 'subagent') {
      const input = { description: 'Look around', prompt: 'Look', subagent_type: 'explore' };
      tool(S, 't3', 'task', { status: 'running', input });
      emit('session.created', { info: { id: 'ses_2', parentID: S, title: 'Look around (@explore subagent)', permission: [{ permission: 'task', pattern: '*', action: 'deny' }] } });
      tool(S, 't3', 'task', { status: 'running', input, metadata: { sessionId: 'ses_2' } });
      message('ses_2', 'Nothing here');
      idle('ses_2');
      tool(S, 't3', 'task', { status: 'completed', input, metadata: { sessionId: 'ses_2' }, output: '<task_result>\nNothing here\n</task_result>' });
    }
    if (text === 'quota') emit('session.status', { sessionID: S, status: { type: 'retry', attempt: 1, message: 'Free usage exceeded', action: { reason: 'free_tier_limit' } } });
    if (text === 'broken') return emit('session.error', { sessionID: S, error: { name: 'APIError', data: { message: 'No such model' } } }), idle();
    message(S, agent === 'plan' ? '# The plan\n1. Go' : `Said: ${text}`);
    idle();
  }
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const d of req) raw += d;
    const body = raw && JSON.parse(raw);
    const send = (v, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(v === undefined ? '' : JSON.stringify(v));
    if (req.headers.authorization !== `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_SERVER_PASSWORD}`).toString('base64')}`) return send({}, 401);
    if (req.url === '/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: {"type":"server.connected","properties":{}}\n\n');
      return streams.add(res);
    }
    if (req.method !== 'GET') note({ method: `${req.method} ${req.url}`, params: body });
    if (req.url === '/command') return send([{ name: 'review', description: 'review changes', source: 'command', hints: ['$ARGUMENTS'] }, { name: 'git/hello', source: 'skill', hints: [] }]);
    if (req.url === `/session/${S}/command`) return send(true), void setTimeout(() => play(`${body.command}(${body.arguments})`, body.agent), 5);
    if (req.url === `/session/${S}/summarize`) return send(true), void setTimeout(() => (emit('session.status', { sessionID: S, status: { type: 'busy' } }), emit('session.compacted', { sessionID: S }), idle()), 5);
    if (req.url === '/config/providers') return send({ providers: [{ id: 'free', name: 'Free', models: { m1: { id: 'm1', name: 'Model 1', limit: { context: 1000 }, variants: { low: {}, high: {} } }, old: { id: 'old', name: 'Old', status: 'deprecated' } } }], default: { free: 'm1' } });
    if (req.url === '/session') return send({ id: S });
    if (req.method === 'PATCH') return req.url === `/session/${S}` || req.url === '/session/ses_2' ? send({ id: S }) : send({ name: 'NotFoundError', data: { message: 'Session not found' } }, 404);
    if (req.url.endsWith('/prompt_async')) return send(undefined, 204), void setTimeout(() => play(body.parts[0].text, body.agent), 5);
    if (req.url.endsWith('/abort')) return send(true), idle();
    const [, id] = /^\/(?:permission|question)\/([^/]+)\//.exec(req.url) ?? [];
    if (id) return send(true), void waiting.get(id)(body);
    send(true);
  });
  server.listen(0, '127.0.0.1', () => console.log(`opencode server listening on http://127.0.0.1:${server.address().port}`));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) ({ codex, agy, opencode })[process.argv[2]](process.argv.slice(3));
