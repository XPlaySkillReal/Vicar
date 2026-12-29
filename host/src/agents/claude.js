// Claude Code through the Claude Agent SDK, driving the `claude` that is
// installed and signed in on this machine. One process per thread, which stays
// between turns and is resumed by its session id when it is gone.

import { spawn } from 'node:child_process';
import os from 'node:os';
import { getSessionInfo, getSessionMessages, listSessions, query } from '@anthropic-ai/claude-agent-sdk';
import { agentEnv, clip, log, newId, run, which } from '../util.js';
import { Recording } from '../past.js';
import { count, patchOf } from './common.js';

const MODES = { ask: 'default', edits: 'acceptEdits', auto: 'auto', full: 'bypassPermissions' };
const PLAN_CAPTURED = "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.";
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Tests leave out the user's own hooks and tools.
const SOURCES = (process.env.VICAR_CLAUDE_SETTINGS ?? 'user,project,local').split(',').filter(Boolean);
const isRoot = () => process.getuid?.() === 0;

const options = (cwd, extra = {}) => ({
  cwd,
  env: agentEnv({ CLAUDE_AGENT_SDK_CLIENT_APP: 'vicar-host' }),
  pathToClaudeCodeExecutable: which('claude') ?? 'claude',
  settingSources: SOURCES,
  systemPrompt: { type: 'preset', preset: 'claude_code' },
  stderr: (d) => log.debug('claude:', d.trim()),
  ...extra,
});

/**
 * An agent with a job of Vicar's own (the orchestrator): the tools Vicar gives
 * it and a look at files, none of the user's settings, hooks and servers.
 * Every other tool is text it would read again with each model call.
 */
const onlyTools = (mcp, system) => ({
  mcpServers: Object.fromEntries(Object.entries(mcp).map(([k, v]) => [k, { ...v, alwaysLoad: true }])),
  strictMcpConfig: true,
  settingSources: [],
  settings: { autoMemoryEnabled: false },
  settingsDelivery: 'argv', // nothing secret in it, and older versions read only that
  tools: ['Read'],
  allowedTools: ['Read', ...Object.keys(mcp).map((k) => `mcp__${k}`)],
  systemPrompt: system,
  env: agentEnv({ CLAUDE_AGENT_SDK_CLIENT_APP: 'vicar-host', MCP_TOOL_TIMEOUT: String(16 * 60_000), ENABLE_TOOL_SEARCH: 'false' }),
});

// Vicar has these itself (commands.js); the others are nothing without a terminal or not meant for you.
const VICARS = new Set(['model', 'effort', 'rename']);
const NOT_HERE = new Set(['color', 'focus', 'workflow-launch-exec']);

/** Its "/" commands and skills in the words of Vicar. */
export const commandsFrom = (list) =>
  (list ?? [])
    .filter((c) => !(c.builtin && VICARS.has(c.name)) && !NOT_HERE.has(c.name) && !/^__/.test(c.name) && !/^(\(removed\)|Renamed to )/.test(c.description ?? ''))
    .map((c) => ({ name: c.name, note: c.menuDescription || c.description, hint: c.argumentHint, aliases: c.aliases }));

/** Runs in surroundings Vicar prepares, whose commands and files are another machine's. */
function startVia({ command: [cmd, ...before], args: after = [] }, { command, args, env, signal }) {
  return spawn('bash', [cmd, ...before, which(command) ?? command, ...args, ...after], { cwd: os.homedir(), env, signal, stdio: ['pipe', 'pipe', 'ignore'] });
}

/** Messages for a running query, pushed one by one. */
class Input {
  constructor() {
    this.queue = [];
    this.closed = false;
  }

  push(m) {
    this.queue.push(m);
    this.wake?.();
  }

  close() {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.queue.length) yield this.queue.shift();
      if (this.closed) return;
      await new Promise((r) => (this.wake = r));
    }
  }
}

const userMessage = (text, more = {}) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null, ...more });

export class ClaudeDriver {
  /** @param {import('../thread.js').Thread} thread  @param {{ mcp?: object, via?: object, query?: Function }} ctx */
  constructor(thread, { mcp = null, via = null, canAuto = () => true, query: start = query } = {}) {
    this.thread = thread;
    this.ctx = { mcp, via, start, canAuto };
    this.input = null;
    this.blocks = new Map(); // "<parent>:<index>" -> item id, while they are written
    this.tools = new Map(); // tool_use id -> { name, input, kind }
    this.tasks = new Map(); // task id -> subagent item id
    this.live = []; // what Claude itself lists as running in the background
    this.totals = new Map(); // model -> what this process had used before
    this.todo = new Map(); // Claude's own task list: id -> { text, status }
    this.always = [];
    this.handed = new Map(); // subagent's item id -> its report
  }

  permissionMode({ mode, plan } = this.thread.meta) {
    if (plan) return 'plan';
    const wanted = mode === 'full' && isRoot() ? 'auto' : (MODES[mode] ?? 'auto');
    // Not every model has the check that "auto" relies on.
    return wanted === 'auto' && !this.ctx.canAuto(this.thread.meta.model) ? 'default' : wanted;
  }

  open() {
    const { meta } = this.thread;
    const { mcp, via, start } = this.ctx;
    this.input = new Input();
    this.applied = { mode: this.permissionMode() };
    const extra = {
      includePartialMessages: true,
      forwardSubagentText: true,
      agentProgressSummaries: true,
      permissionMode: this.applied.mode,
      allowDangerouslySkipPermissions: !isRoot(),
      thinking: { type: 'adaptive', display: 'summarized' },
      canUseTool: (name, input, opts) => this.canUse(name, input, opts),
      ...(meta.model ? { model: meta.model } : {}),
      ...(EFFORTS.includes(meta.effort) ? { effort: meta.effort } : {}),
      ...(meta.session ? { resume: meta.session } : {}),
      ...(mcp ? onlyTools(mcp, meta.system) : {}),
      ...(meta.allowed ? { allowedTools: meta.allowed } : {}),
      ...(meta.disallowed ? { disallowedTools: meta.disallowed } : {}),
      ...(via ? { spawnClaudeCodeProcess: (o) => startVia(via, o) } : {}),
    };
    this.query = start({ prompt: this.input, options: options(meta.cwd, extra) });
    this.loop(this.query);
    if (!mcp) this.query.supportedCommands?.().then((list) => this.thread.setCommands(commandsFrom(list)), (err) => log.info(`claude commands: ${err.message}`));
  }

  async loop(q) {
    let error = null;
    try {
      for await (const m of q) {
        try {
          this.on(m);
        } catch (err) {
          log.warn(`${this.thread.id}: ${m.type} ${m.subtype ?? ''}: ${err.stack}`);
        }
      }
    } catch (err) {
      error = err;
    }
    if (this.closed || this.query !== q) return;
    this.query = this.input = null;
    const text = error?.message ?? '';
    // An old session file can be gone; the thread then goes on with a new one.
    if (/No conversation found/i.test(text)) this.thread.meta.session = null;
    this.thread.exited(text ? friendly(text) : this.thread.turn ? 'Claude Code ended unexpectedly' : null);
  }

  async send({ text }) {
    if (!which('claude')) throw Object.assign(new Error('Claude Code is not installed on this server'), { code: 'missing' });
    if (!this.query) this.open();
    else await this.configure(this.thread.meta);
    this.input.push(userMessage(text));
  }

  /** Claude takes it up at its next step. */
  async steer({ text }) {
    this.input.push(userMessage(text, { priority: 'next' }));
  }

  async interrupt() {
    this.stopping = true;
    await this.query?.interrupt();
  }

  async stopAgent(itemId) {
    const task = [...this.tasks].find(([, id]) => id === itemId)?.[0];
    if (!task) throw new Error('This subagent is no longer running');
    await this.query.stopTask(task);
  }

  async configure(patch) {
    if (!this.query) return;
    const mode = this.permissionMode();
    // It may have gone into plan mode by itself, which carrying out its plan ends.
    if (mode !== this.applied.mode || (this.entered && 'plan' in patch)) {
      await this.query.setPermissionMode(mode);
      this.entered = false;
      this.applied.mode = mode;
    }
    const { meta } = this.thread;
    if ('model' in patch && (this.applied.model ?? meta.model) !== meta.model) await this.query.setModel(meta.model || undefined);
    if ('effort' in patch && (this.applied.effort ?? meta.effort) !== meta.effort) await this.query.applyFlagSettings({ effortLevel: meta.effort || null });
    Object.assign(this.applied, { model: meta.model, effort: meta.effort });
  }

  close() {
    this.closed = true;
    this.input?.close();
    this.query?.close();
    this.query = null;
  }

  /** Something still runs in the background, so the process has to stay. */
  get busy() {
    return this.tasks.size > 0;
  }

  /** Also what has no item that runs, e.g. a monitor, whose call is over at once. */
  get background() {
    return this.live.length > 0;
  }

  // --- permission, questions, plans --------------------------------------------------

  async canUse(name, input, { signal, suggestions, title, description, decisionReason, blockedPath, toolUseID, agentID }) {
    const parent = agentID ? (this.tasks.get(agentID) ?? null) : null;
    if (name === 'ExitPlanMode') {
      this.thread.proposePlan(String(input.plan ?? ''), { tool: toolUseID });
      return { behavior: 'deny', message: PLAN_CAPTURED };
    }
    if (name === 'AskUserQuestion') {
      const questions = (input.questions ?? []).map((q) => ({
        question: q.question,
        header: q.header,
        multi: Boolean(q.multiSelect),
        options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description, preview: o.preview })),
      }));
      const reply = await this.thread.ask({ kind: 'question', title: questions[0]?.question ?? '', questions, parent, tool: toolUseID }, signal);
      if (!reply) return { behavior: 'deny', message: 'The user did not answer.', interrupt: true };
      const answers = Object.fromEntries(Object.entries(reply.answers).map(([q, a]) => [q, Array.isArray(a) ? a.join(', ') : a]));
      return { behavior: 'allow', updatedInput: { ...input, answers } };
    }
    const tool = describe(name, input);
    const reply = await this.thread.ask(
      {
        kind: 'approval',
        title: title ?? tool.title,
        detail: tool.detail,
        what: tool.kind,
        path: tool.path ?? blockedPath,
        patch: tool.patch,
        reason: decisionReason ?? (description && description !== tool.title ? description : undefined),
        always: Boolean(suggestions?.length),
        parent,
        tool: toolUseID,
      },
      signal,
    );
    if (!reply) return { behavior: 'deny', message: 'The user stopped this.', interrupt: true };
    if (reply.decision === 'deny') return { behavior: 'deny', message: reply.message ? `The user declined this and said: ${reply.message}` : 'The user declined this.', interrupt: !reply.message };
    return { behavior: 'allow', updatedInput: input, ...(reply.decision === 'always' ? { updatedPermissions: suggestions.filter((s) => s.type !== 'setMode') } : {}) };
  }

  // --- what Claude reports --------------------------------------------------------------

  on(m) {
    const t = this.thread;
    if (m.session_id && !m.parent_tool_use_id) t.session(m.session_id);
    switch (m.type) {
      case 'system':
        return this.onSystem(m);
      case 'stream_event':
        return this.onStream(m);
      case 'assistant':
        return this.onAssistant(m);
      case 'user':
        return this.onUser(m);
      case 'result':
        return this.onResult(m);
      case 'conversation_reset':
        this.todo.clear();
        this.totals.clear(); // it counts from the start again
        return t.cleared();
      case 'rate_limit_event':
        return this.onLimits(m.rate_limit_info);
      default:
    }
  }

  onSystem(m) {
    const t = this.thread;
    if (m.subtype === 'init') {
      if (!t.commands.length && !this.ctx.mcp) t.setCommands((m.slash_commands ?? []).map((name) => ({ name })));
      t.meta.running = m.model;
    } else if (m.subtype === 'commands_changed') t.setCommands(commandsFrom(m.commands));
    else if (m.subtype === 'compact_boundary') {
      t.item({ id: newId('n_'), type: 'compaction', from: m.compact_metadata?.pre_tokens, to: m.compact_metadata?.post_tokens, auto: m.compact_metadata?.trigger === 'auto' });
      if (m.compact_metadata?.post_tokens) t.context(m.compact_metadata.post_tokens, null);
    } else if (m.subtype === 'background_tasks_changed') this.live = (m.tasks ?? []).filter((x) => !x.ambient);
    else if (m.subtype === 'task_started') this.onTask(m, { status: 'running', title: m.description, kind: m.subagent_type ?? m.task_type, prompt: clip(m.prompt, 20000), background: m.is_backgrounded || undefined });
    else if (m.subtype === 'task_progress') this.onTask(m, { last: m.summary ?? m.description, tokens: m.usage?.total_tokens, steps: m.usage?.tool_uses });
    else if (m.subtype === 'task_updated' && m.patch?.is_backgrounded) this.onTask(m, { background: true });
    else if (m.subtype === 'task_notification') {
      const status = { completed: 'done', failed: 'error', stopped: 'stopped' }[m.status] ?? 'done';
      this.onTask(m, { status, result: clip(this.report(m), 20000), tokens: m.usage?.total_tokens, steps: m.usage?.tool_uses });
      this.tasks.delete(m.task_id);
    } else if (m.subtype === 'api_retry' && m.attempt > 1) t.item({ id: `${t.turn?.id}-retry`, type: 'notice', level: 'warn', text: `Claude does not answer (${m.error_status ?? m.error}). Trying again, ${m.attempt} of ${m.max_retries}.` });
    else if (m.subtype === 'local_command_output') t.item({ id: newId('n_'), type: 'text', text: String(m.content ?? '') });
    else if (m.subtype === 'model_refusal_fallback' || m.subtype === 'informational') m.content && t.notice(String(m.content), { level: 'info' });
  }

  /** What a subagent found. One in the background hands it over with a tool; the notice then only says so. */
  report({ task_id: task, tool_use_id: tool, summary }) {
    const id = this.tasks.get(task) ?? tool ?? task;
    const handed = this.handed.get(id);
    this.handed.delete(id);
    if (!/^This agent's report was delivered to you/.test(summary ?? '')) return summary;
    return handed ?? [...this.thread.items.values()].findLast((i) => i.parent === id && i.type === 'text' && i.text)?.text;
  }

  /** Subagents, background commands and the like. */
  onTask(m, patch) {
    if (m.ambient || m.skip_transcript) return;
    const id = this.tasks.get(m.task_id) ?? m.tool_use_id ?? m.task_id;
    const known = this.thread.items.get(id);
    if (m.subtype === 'task_started') this.tasks.set(m.task_id, id);
    if (!known && m.subtype !== 'task_started') return;
    // Claude also calls a command that takes a while a task: it keeps its own card.
    if (known?.type === 'tool') {
      const bg = known.background || patch.background;
      if (bg) this.thread.item({ id, background: true, status: patch.status ?? 'running', ...(patch.result && !known.output ? { output: patch.result } : {}) });
      return;
    }
    for (const k of Object.keys(patch)) if (patch[k] === undefined || patch[k] === '') delete patch[k];
    this.thread.item({ id, type: 'subagent', ...patch });
  }

  onStream({ event: e, parent_tool_use_id: parent }) {
    const t = this.thread;
    const key = `${parent ?? ''}:${e.index}`;
    if (e.type === 'message_start') {
      if (!parent) t.turnStarted();
      const u = e.message?.usage;
      if (u?.cache_creation && !parent) this.hourCache = (u.cache_creation.ephemeral_1h_input_tokens ?? 0) > 0 || (this.hourCache && !u.cache_creation.ephemeral_5m_input_tokens);
      if (!parent && u) this.contextUsed = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    } else if (e.type === 'content_block_start') {
      const type = { text: 'text', thinking: 'thinking' }[e.content_block.type];
      if (!type) return;
      const id = newId('m_');
      this.blocks.set(key, id);
      t.item({ id, type, text: '', streaming: true, ...(parent ? { parent } : {}) });
    } else if (e.type === 'content_block_delta') {
      const id = this.blocks.get(key);
      if (id) t.delta(id, 'text', e.delta.text ?? e.delta.thinking ?? '');
    } else if (e.type === 'message_delta' && !parent && e.usage) {
      t.context((this.contextUsed ?? 0) + (e.usage.output_tokens ?? 0), this.contextMax);
      t.cachedFor(this.hourCache ? 3_600_000 : 300_000);
    }
  }

  onAssistant(m) {
    const t = this.thread;
    const parent = m.parent_tool_use_id ?? undefined;
    if (!parent) t.turnStarted();
    if (m.error && !parent) this.lastError = { code: m.error, text: textOf(m.message.content) };
    m.message.content.forEach((b) => {
      if (b.type === 'text' || b.type === 'thinking') {
        const text = b.text ?? b.thinking ?? '';
        // The block that was streamed gets its final text; subagents come whole.
        const id = this.writing(b.type, parent);
        if (!text.trim()) return id && t.item({ id, text: '', streaming: undefined, hidden: true });
        t.item({ id: id ?? newId('m_'), type: b.type, text, streaming: undefined, ...(parent ? { parent } : {}) });
      } else if (b.type === 'tool_use' || b.type === 'server_tool_use' || b.type === 'mcp_tool_use') this.onTool(b, parent);
    });
  }

  /** The oldest item of this type that is still being written on that level. */
  writing(type, parent) {
    for (const [key, id] of this.blocks) {
      if (!key.startsWith(`${parent ?? ''}:`) || this.thread.items.get(id)?.type !== type) continue;
      this.blocks.delete(key);
      return id;
    }
    return null;
  }

  onTool(b, parent) {
    const t = this.thread;
    const { name, input = {} } = b;
    this.tools.set(b.id, { name, input });
    if (name === 'SubagentHandback') {
      const words = Object.values(input).filter((v) => typeof v === 'string').sort((x, y) => y.length - x.length)[0];
      if (parent && words) this.handed.set(parent, words);
      return;
    }
    if (name === 'EnterPlanMode' && !parent) this.entered = true;
    if (['ExitPlanMode', 'EnterPlanMode', 'AskUserQuestion', 'ToolSearch', 'TaskList', 'TaskGet'].includes(name)) return;
    if (name === 'TodoWrite') return !parent && t.todos((input.todos ?? []).map((x) => ({ text: x.content, status: TODO[x.status] ?? 'open' })));
    if (name === 'TaskCreate') return;
    if (name === 'TaskUpdate') {
      const task = this.todo.get(String(input.taskId));
      if (!task || parent) return;
      if (input.status === 'deleted') this.todo.delete(String(input.taskId));
      else Object.assign(task, { status: TODO[input.status] ?? task.status, text: input.subject ?? task.text });
      return t.todos([...this.todo.values()]);
    }
    if (name === 'Agent' || name === 'Task') {
      return t.item({ id: b.id, type: 'subagent', status: 'running', title: input.description ?? 'Subagent', kind: input.subagent_type ?? 'general-purpose', prompt: clip(input.prompt, 20000), model: input.model, background: input.run_in_background || undefined, parent });
    }
    const d = describe(name, input);
    if (d.kind === 'edit' && d.path?.includes('/.claude/plans/')) return; // its own copy of a plan, which comes as a card
    t.item({ id: b.id, type: 'tool', status: 'running', name, kind: d.kind, title: d.title, detail: d.detail, path: d.path, patch: d.patch, parent });
  }

  onUser(m) {
    const t = this.thread;
    if (typeof m.message.content === 'string') return;
    for (const b of m.message.content) {
      if (b.type !== 'tool_result') continue;
      const tool = this.tools.get(b.tool_use_id);
      this.tools.delete(b.tool_use_id);
      const r = m.tool_use_result;
      if (tool?.name === 'TaskCreate' && !m.parent_tool_use_id) {
        const id = r?.task?.id ?? /#(\d+)/.exec(textOf(b.content))?.[1];
        if (id) this.todo.set(String(id), { text: tool.input.subject ?? r?.task?.subject ?? '', status: 'open' });
        t.todos([...this.todo.values()]);
        continue;
      }
      const item = t.items.get(b.tool_use_id);
      if (!item) continue;
      if (item.type === 'subagent') {
        // Running on in the background: its own notice ends it.
        if (item.status === 'running' && !item.background && r?.status !== 'async_launched') t.item({ id: item.id, status: b.is_error ? 'error' : 'done', result: item.result ?? clip(textOf(b.content), 20000) });
        else if (r?.status === 'async_launched') t.item({ id: item.id, background: true });
        continue;
      }
      if (r?.backgroundTaskId) {
        t.item({ id: item.id, background: true, output: textOf(b.content) });
        continue;
      }
      const patch = Array.isArray(r?.structuredPatch) && r.structuredPatch.length ? patchText(r.structuredPatch) : undefined;
      t.item({
        id: item.id,
        status: b.is_error ? 'error' : 'done',
        output: item.kind === 'read' && !b.is_error ? undefined : textOf(b.content),
        ...(patch ? { patch, ...count(patch) } : {}),
      });
    }
  }

  onResult(m) {
    const t = this.thread;
    for (const [model, u] of Object.entries(m.modelUsage ?? {})) {
      const old = this.totals.get(model) ?? {};
      const more = (k) => Math.max(0, (u[k] ?? 0) - (old[k] ?? 0));
      const rec = { model: u.canonicalModel ?? model, input: more('inputTokens'), output: more('outputTokens'), cacheRead: more('cacheReadInputTokens'), cacheWrite: more('cacheCreationInputTokens'), cost: more('costUSD') };
      if (rec.input || rec.output || rec.cacheRead || rec.cacheWrite) t.used(rec);
      this.totals.set(model, { ...u });
      // The window of the model the thread itself runs on, not of a helper.
      if (model === t.meta.running || u.canonicalModel === t.meta.running) this.contextMax = u.contextWindow;
    }
    if (t.meta.context) t.context(t.meta.context.used, this.contextMax);
    this.query?.getContextUsage({ detail: 'summary' }).then((c) => t.context(c.totalTokens, c.maxTokens), () => {});
    const stopped = this.stopping || /abort|interrupt/.test(m.terminal_reason ?? '');
    this.stopping = false;
    const err = this.lastError;
    this.lastError = null;
    if (m.subtype === 'success' && !m.is_error && !stopped) return t.turnEnded({ state: 'done' });
    if (stopped) return t.turnEnded({ state: 'interrupted' });
    const text = err?.text || m.errors?.join('\n') || m.result || 'Claude Code stopped with an error';
    const limit = err?.code === 'rate_limit' || err?.code === 'billing_error' || this.rejected;
    return t.turnEnded({ state: 'error', error: friendly(text), code: limit ? 'limit' : err?.code === 'authentication_failed' ? 'login' : null, until: this.rejected ?? null });
  }

  onLimits(info) {
    this.rejected = info.status === 'rejected' ? (info.resetsAt ?? 0) * 1000 : null;
    const windows = info.unifiedWindows ?? (info.rateLimitType ? { [info.rateLimitType]: info } : {});
    const limits = Object.entries(windows)
      .filter(([, w]) => w?.utilization != null)
      // The limit of a single model comes without its name here; the full answer before had it.
      .map(([k, w]) => ({ ...(k === 'seven_day_overage_included' ? scoped : { id: k }), used: Math.round(w.utilization * 1000) / 10, resetsAt: (w.resetsAt ?? 0) * 1000 }))
      .filter((l) => LIMITS.includes(l.id) || l.label);
    this.thread.emit('limits', { agent: 'claude', limits });
  }
}

const LIMITS = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];
let scoped = null; // { id, label } of the model with a weekly limit of its own

/** The answer to "how much is used" as limits. One that has not started yet has no reset (0). */
export function limitsFrom(rate) {
  const of = (w, more) => ({ ...more, used: w.utilization_precise ?? w.utilization, resetsAt: Date.parse(w.resets_at) || 0 });
  const known = (w) => typeof w?.utilization === 'number';
  const out = new Map(LIMITS.filter((id) => known(rate[id])).map((id) => [id, of(rate[id], { id })]));
  const models = (Array.isArray(rate.model_scoped) ? rate.model_scoped : []).filter((w) => known(w) && w.display_name).map((w) => of(w, { id: `seven_day_${w.display_name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`, label: w.display_name }));
  for (const m of models) out.set(m.id, m);
  scoped = models[0] ? { id: models[0].id, label: models[0].label } : null;
  const extra = rate.extra_usage;
  const spent = extra?.monthly_limit > 0 && extra.used_credits >= 0 ? (extra.used_credits / extra.monthly_limit) * 100 : extra?.utilization;
  if (extra?.is_enabled && typeof spent === 'number') out.set('monthly_spend', { id: 'monthly_spend', used: Math.min(100, spent), resetsAt: 0 });
  return [...out.values()];
}

const TODO = { pending: 'open', in_progress: 'running', completed: 'done' };

function friendly(text) {
  if (/Invalid API key|Please run \/login|OAuth token|authentication/i.test(text)) return `Claude Code is not signed in on this server. ${text}`;
  return text.replace(/^Error:\s*/, '').slice(0, 2000);
}

export const textOf = (content) => (typeof content === 'string' ? content : (content ?? []).map((c) => c.text ?? (c.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n'));

/** A tool call in the words of Vicar: what kind of step, one line about it, the rest on demand. */
export function describe(name, input = {}) {
  const file = input.file_path ?? input.notebook_path ?? input.path;
  switch (name) {
    case 'Bash':
      return { kind: 'command', title: input.description ?? input.command ?? '', detail: input.command };
    case 'Edit':
      return { kind: 'edit', title: file, path: file, patch: patchOf(input.old_string, input.new_string) };
    case 'MultiEdit':
      return { kind: 'edit', title: file, path: file, patch: (input.edits ?? []).map((e) => patchOf(e.old_string, e.new_string)).join('\n') };
    case 'Write':
      return { kind: 'edit', title: file, path: file, patch: patchOf('', input.content) };
    case 'NotebookEdit':
      return { kind: 'edit', title: file, path: file, patch: patchOf('', input.new_source) };
    case 'Read':
      return { kind: 'read', title: file, path: file };
    case 'Grep':
    case 'Glob':
      return { kind: 'search', title: [input.pattern, input.path].filter(Boolean).join('  in  ') };
    case 'WebSearch':
      return { kind: 'web', title: input.query };
    case 'WebFetch':
      return { kind: 'web', title: input.url, detail: input.prompt };
    case 'Skill':
      return { kind: 'skill', title: input.skill, detail: input.args };
    default: {
      const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? [];
      return { kind: server ? 'mcp' : 'tool', title: server ? `${server}: ${tool}` : name, detail: Object.keys(input).length ? clip(JSON.stringify(input, null, 2), 8000) : undefined };
    }
  }
}

const patchText = (hunks) => clip(hunks.map((h) => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...h.lines].join('\n')).join('\n'), 40000);

// --- the agent on this machine -----------------------------------------------------------

/** Ask a Claude process something without a turn: costs nothing. */
async function control(fn, cwd = '/', more = {}) {
  const input = new Input();
  const q = query({ prompt: input, options: options(cwd, { permissionMode: 'default', ...more }) });
  const drain = (async () => {
    try {
      for await (const _ of q);
    } catch {
      /* closed */
    }
  })();
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('Claude Code did not answer in time')), 30000).unref?.());
  try {
    return await Promise.race([fn(q), timeout]);
  } finally {
    input.close();
    q.close();
    await drain;
  }
}

// --- conversations from outside of Vicar -------------------------------------------------

const pastOf = (s) => ({ session: s.sessionId, cwd: s.cwd, title: s.customTitle || s.summary || s.firstPrompt || '', branch: s.gitBranch ?? null, at: s.lastModified });

/** What you wrote yourself of a saved message, or null: much in there is Claude Code's own. */
function said(content) {
  const text = textOf(content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>|<\/?pasted_content\b[^>]*>/g, '').trim();
  const [, command] = /<command-name>\s*([^<]*?)\s*<\/command-name>/.exec(text) ?? [];
  if (command) return `${command} ${/<command-args>\s*([^<]*?)\s*<\/command-args>/.exec(text)?.[1] ?? ''}`.trim();
  return /^(<(task-notification|local-command|bash-|command-|teammate-|cross-session-|agent-message)|Caveat: The messages below|Another Claude session sent a message)/.test(text) ? null : text || null;
}

/** Saved messages as items (past.js). */
export function replay(messages) {
  const rec = new Recording();
  const driver = new ClaudeDriver(rec, {});
  for (const m of messages) {
    if (m.timestamp) rec.now = Date.parse(m.timestamp) || rec.now;
    if (m.type === 'assistant') {
      driver.onAssistant(m);
      for (const b of m.message.content) if (b.name === 'ExitPlanMode' && b.input?.plan) rec.proposePlan(String(b.input.plan));
    } else if (m.type === 'user') {
      const { content } = m.message;
      const results = Array.isArray(content) && content.some((b) => b.type === 'tool_result');
      if (results) driver.onUser(m);
      if (results || m.parent_tool_use_id) continue;
      const text = said(content);
      if (!text) continue;
      if (text.startsWith('[Request interrupted')) rec.end('interrupted');
      else if (text.startsWith('This session is being continued from a previous conversation')) rec.item({ id: newId('n_'), type: 'compaction' });
      else rec.begin(text);
    }
  }
  return rec.list();
}

export const claude = {
  id: 'claude',
  label: 'Claude Code',
  bin: 'claude',
  steer: true,
  plan: true,
  Driver: ClaudeDriver,
  modes: () => (isRoot() ? ['ask', 'edits', 'auto'] : ['ask', 'edits', 'auto', 'full']),
  login: 'claude auth login',

  past: {
    list: async () => (await listSessions({ limit: 200, includeProgrammatic: false })).filter((s) => !s.archived).map(pastOf),
    async read(id) {
      const info = await getSessionInfo(id);
      if (!info) throw new Error('Claude Code no longer has this conversation');
      return { ...pastOf(info), items: replay(await getSessionMessages(id)) };
    },
  },

  async signedIn() {
    const r = await run('claude', ['auth', 'status', '--json'], { timeoutMs: 15000 });
    try {
      return JSON.parse(r.stdout).loggedIn === true;
    } catch {
      return null;
    }
  },

  async models() {
    const list = await control((q) => q.supportedModels());
    return list.map((m) => ({ id: m.value === 'default' ? '' : m.value, label: m.displayName, note: m.description, efforts: m.supportedEffortLevels ?? [], auto: m.supportsAutoMode === true }));
  },

  /** A look only: no hooks and no MCP servers of the folder start for it. */
  commands: async (cwd) => commandsFrom(await control((q) => q.supportedCommands(), cwd, { strictMcpConfig: true, settings: { disableAllHooks: true }, settingsDelivery: 'argv' })),

  /** One answer as JSON: no tools, no settings, no saved session. What goes in is never on the command line. */
  think({ system, input, schema, model, effort, timeoutMs = 60_000 }) {
    const args = ['-p', ...(model ? ['--model', model] : []), ...(EFFORTS.includes(effort) ? ['--effort', effort] : []), '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--system-prompt', system, '--output-format', 'json', '--json-schema', JSON.stringify(schema)];
    return run('claude', args, { cwd: os.tmpdir(), input, timeoutMs });
  },

  async limits() {
    const [u, who] = await control((q) => Promise.all([q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), q.accountInfo().catch(() => null)]));
    if (!u.rate_limits_available) return { limits: [] };
    if (!u.rate_limits) throw new Error('Claude Code could not read its limits');
    return { plan: u.subscription_type ?? null, account: who?.email ? { email: who.email, org: who.organization ?? null } : null, limits: limitsFrom(u.rate_limits) };
  },
};
