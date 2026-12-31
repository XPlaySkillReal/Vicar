// The Antigravity CLI through `agy acp`, the Agent Client Protocol over stdin
// and stdout. One process per thread, resumed by its session id. What its
// subagents do is only in its own files, so that is read from there.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clip, log, run, which } from '../util.js';
import { Rpc, count, firstLine, formQuestions, json, patchOf, startAgent } from './common.js';

const MODES = { ask: 'default', edits: 'accept-edits', auto: 'auto', full: 'auto' };
const TODO = { pending: 'open', in_progress: 'running', completed: 'done' };
const STATUS = { pending: 'running', in_progress: 'running', completed: 'done', failed: 'error' };
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const LOOK_MS = 1500; // at the files of its subagents
const QUIET_MS = 4000; // work of its own accord has no end that is told
const DIED = /^\n\u26a0 ([^]+)\n$/; // it tells an error that ended its turn as a text, and the turn as a normal end
const DYING = /^\n(\u26a0( [^]*)?)?$/; // the first pieces of one
const brain = () => path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');

export class AntigravityDriver {
  constructor(thread, { mcp = null } = {}) {
    this.thread = thread;
    this.mcp = mcp;
    this.prompts = 0; // sent and not answered yet; a second one goes into the running turn
    this.tools = new Map(); // toolCallId -> what is known of it
    this.subs = new Map(); // item id -> { conversation, role, type, seen }
    this.writing = null; // the text item that is being written
    this.died = null; // the error its turn seems to end with
    this.held = null; // a text that may become one
  }

  get full() {
    return this.thread.meta.mode === 'full' && !this.mcp;
  }

  async open() {
    const { meta } = this.thread;
    this.startedFull = this.full;
    // With settings of its own: those of the terminal may allow everything, and
    // here the mode of the thread decides. Sign-in and conversations are the same.
    const args = ['acp', '--cli_dir_name', 'vicar', ...(this.full ? ['--dangerously-skip-permissions'] : [])];
    const rpc = (this.rpc = new Rpc(startAgent('agy', args, { cwd: meta.cwd }), {
      request: (m, p) => this.onRequest(m, p),
      notify: (m, p) => m === 'session/update' && p.sessionId === (this.id ??= p.sessionId) && this.onUpdate(p.update),
      exit: (message) => {
        if (this.closed || this.rpc !== rpc) return;
        this.rpc = this.opening = null;
        this.thread.exited(this.thread.turn ? friendly(message) : null);
      },
    }));
    await rpc.call('initialize', { protocolVersion: 1, clientInfo: { name: 'vicar', title: 'Vicar', version: '1' }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } } }, 30_000);
    const mcpServers = Object.entries(this.mcp ?? {}).map(([name, s]) => ({ name, command: s.command, args: s.args ?? [], env: Object.entries(s.env ?? {}).map(([k, value]) => ({ name: k, value })) }));
    const params = { cwd: meta.cwd, mcpServers, ...(this.mcp ? { _meta: { antigravity: { systemPrompt: { append: meta.system }, eagerMcpServers: Object.keys(this.mcp) } } } : {}) };
    let session = null;
    if (meta.session) {
      this.id = meta.session;
      try {
        session = await rpc.call('session/resume', { ...params, sessionId: meta.session }, 60_000);
      } catch (err) {
        log.info(`agy resume: ${err.message}`);
        if (this.closed || rpc.done) throw err;
        this.thread.notice('Antigravity no longer has this conversation. It goes on without what was said before.', { level: 'warn' });
      }
    }
    if (!session) {
      this.id = null; // its first updates can come together with the answer, before the id is set below
      session = await rpc.call('session/new', params, 60_000);
    }
    this.id = session.sessionId ?? this.id;
    this.options = Object.fromEntries((session.configOptions ?? []).map((o) => [o.id, o.currentValue]));
    this.defaults = { ...this.options };
    this.thread.session(this.id);
  }

  async send({ text }) {
    if (!which('agy')) throw Object.assign(new Error('Antigravity is not installed on this server'), { code: 'missing' });
    if (this.rpc && this.startedFull !== this.full) this.end();
    await (this.opening ??= this.open().catch((err) => {
      this.end();
      throw Object.assign(new Error(friendly(err.message)), { code: loginCode(err.message) });
    }));
    await this.apply();
    this.stopping = false;
    this.died = this.held = null;
    this.prompt(text);
  }

  /** Sent while it works, it takes it up at its next step. */
  async steer({ text }) {
    this.prompt(text);
  }

  prompt(text) {
    const { rpc } = this;
    this.prompts++;
    clearTimeout(this.quiet);
    rpc.call('session/prompt', { sessionId: this.id, prompt: [{ type: 'text', text }] }).then(
      (r) => this.answered(r),
      (err) => rpc === this.rpc && this.answered(null, err),
    );
  }

  answered(r, err) {
    this.prompts = Math.max(0, this.prompts - 1);
    if (r?.usage) this.used(r.usage);
    if (this.prompts) return;
    this.letGo();
    this.done();
    this.usedNow = null;
    if (err) return this.failed(err.message);
    const stopped = this.stopping || r.stopReason === 'cancelled';
    if (this.died && !stopped) return this.failed(this.died);
    if (r.stopReason === 'refusal') this.thread.notice('The model refused to go on.', { level: 'warn' });
    if (r.stopReason === 'max_tokens') this.thread.notice('The answer was too long and was cut off.', { level: 'warn' });
    this.thread.turnEnded({ state: stopped ? 'interrupted' : 'done' });
  }

  failed(message) {
    this.died = this.held = null;
    const limit = /quota|rate.?limit|RESOURCE_EXHAUSTED|429/i.test(message);
    this.thread.turnEnded({ state: 'error', error: friendly(message), code: limit ? 'limit' : loginCode(message), until: limit ? resetOf(message) : null });
  }

  async interrupt() {
    this.stopping = true;
    this.rpc?.notify('session/cancel', { sessionId: this.id });
    if (!this.prompts) await this.thread.turnEnded({ state: 'interrupted' });
  }

  async compact() {
    return this.thread.send({ text: '/compact' });
  }

  /** Mode, model and effort as the thread has them. */
  async apply() {
    const { meta } = this.thread;
    const model = meta.model || this.defaults.model;
    const want = { mode: meta.plan ? 'plan' : (MODES[meta.mode] ?? 'default'), model, thought_level: EFFORTS.includes(meta.effort) ? meta.effort : this.defaults.thought_level };
    if (this.mcp) want.mode = 'default';
    for (const [id, value] of Object.entries(want)) {
      if (value === undefined || this.options[id] === undefined || this.options[id] === value) continue;
      await (id === 'mode' ? this.rpc.call('session/set_mode', { sessionId: this.id, modeId: value }, 15_000) : this.rpc.call('session/set_config_option', { sessionId: this.id, configId: id, value }, 15_000));
      this.options[id] = value;
    }
    meta.running = want.model;
  }

  async configure() {
    if (this.rpc && this.id && this.startedFull === this.full) await this.apply();
  }

  end() {
    this.rpc?.close();
    this.rpc = this.opening = null;
    clearTimeout(this.quiet);
    clearInterval(this.looking);
    this.looking = null;
  }

  close() {
    this.closed = true;
    this.end();
  }

  get busy() {
    return [...this.subs.keys()].some((id) => this.thread.items.get(id)?.status === 'running');
  }

  /** A daemon's call is over at once, and nothing tells when the daemon ends: it may run as long as this process. */
  get background() {
    return Boolean(this.daemon);
  }

  // --- what it asks ------------------------------------------------------------------

  async onRequest(method, p) {
    if (method === 'elicitation/create') {
      if (p.mode && p.mode !== 'form') return { action: 'decline' };
      const form = formQuestions(p.requestedSchema);
      const reply = await this.thread.ask({ kind: 'question', title: form.questions[0]?.question ?? p.message ?? '', questions: form.questions });
      return reply ? { action: 'accept', content: form.content(reply.answers) } : { action: 'cancel' };
    }
    if (method !== 'session/request_permission') throw Object.assign(new Error(`${method} is not supported`), { code: -32601 });
    const { toolCall, options = [] } = p;
    const cancelled = { outcome: { outcome: 'cancelled' } };
    const pick = (o) => (o ? { outcome: { outcome: 'selected', optionId: o.optionId } } : cancelled);
    if (toolCall.toolCallId.startsWith('interaction_')) {
      const question = toolCall.title?.trim() || 'Choose an option.';
      const reply = await this.thread.ask({ kind: 'question', title: question, questions: [{ question, options: options.map((o) => ({ label: o.name || o.optionId })) }] });
      return pick(options.find((o) => (o.name || o.optionId) === reply?.answers[question]));
    }
    // Vicar's tools are what its own agent is for; everything else is not its job.
    const known = { ...this.tools.get(toolCall.toolCallId), ...toolCall };
    if (this.mcp) return pick(options.find((o) => o.kind === (/^(mcp_|call_mcp_tool)/.test(known.name ?? '') || known.kind === 'read' ? 'allow_once' : 'reject_once')));
    const step = describe(known);
    const by = (kind) => options.find((o) => o.kind === kind);
    const reply = await this.thread.ask({ kind: 'approval', title: step.title, detail: step.detail, what: step.kind, path: step.path, patch: step.patch, always: Boolean(by('allow_always')), tool: toolCall.toolCallId });
    if (!reply) return cancelled;
    if (reply.decision !== 'deny') return pick(reply.decision === 'always' ? by('allow_always') : by('allow_once'));
    if (reply.message) setTimeout(() => this.rpc && this.prompt(`The user declined this and said: ${reply.message}`), 0);
    else setTimeout(() => this.interrupt(), 0);
    return pick(by('reject_once'));
  }

  // --- what it reports ------------------------------------------------------------------

  onUpdate(u) {
    const t = this.thread;
    const works = ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(u.sessionUpdate);
    if (works && !this.prompts) {
      // A subagent or a command in the background came back to it.
      t.turnStarted();
      clearTimeout(this.quiet);
      this.quiet = setTimeout(() => !this.prompts && !t.asks.size && (this.letGo(), this.done(), this.died ? this.failed(this.died) : t.turnEnded({ state: 'done' })), QUIET_MS);
    }
    // It goes on: that was not the end.
    if (works && this.died) this.died = this.held = void t.notice(this.died, { level: 'warn' });
    if (works && u.sessionUpdate !== 'agent_message_chunk') this.letGo();
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = (this.held?.content.text ?? '') + (u.content?.text ?? '');
        this.held = DYING.test(text) ? { ...u, content: { type: 'text', text } } : null;
        this.died = DIED.exec(text)?.[1].trim() || null;
        return this.held ? undefined : this.write('text', { ...u, content: { type: 'text', text } });
      }
      case 'agent_thought_chunk':
        return this.write('thinking', u);
      case 'tool_call':
      case 'tool_call_update':
        return this.onTool(u);
      case 'plan':
        return t.todos((u.entries ?? []).map((e) => ({ text: e.content, status: TODO[e.status] ?? 'open' })));
      case 'usage_update':
        if (u._meta?.antigravity?.turnUsage) this.used(u._meta.antigravity.turnUsage);
        return u.used && t.context(u.used, u.size);
      case 'session_info_update':
        return u.title && t.titled(u.title);
      case 'available_commands_update':
        return this.mcp ? undefined : t.setCommands((u.availableCommands ?? []).map((c) => ({ name: c.name, note: c.description, hint: c.input?.hint })));
      default:
    }
  }

  /** What was held back was no error after all. */
  letGo() {
    const { held } = this;
    if (!held || this.died) return;
    this.held = null;
    this.write('text', held);
  }

  write(type, u) {
    const text = u.content?.text ?? '';
    const key = `${type}:${u.messageId ?? ''}`;
    if (this.writing?.key !== key) {
      this.done();
      if (!text.trim()) return;
      const id = `${this.id.slice(0, 8)}.${this.thread.turn?.id ?? 'x'}.${this.thread.items.size}`;
      this.writing = { key, id };
      this.thread.item({ id, type, text: '', streaming: true });
    }
    this.thread.delta(this.writing.id, 'text', text);
  }

  done() {
    if (this.writing && this.thread.items.get(this.writing.id)?.streaming) {
      const { text } = (this.thread.flushDelta(this.writing.id), this.thread.items.get(this.writing.id));
      this.thread.item({ id: this.writing.id, streaming: undefined, text: text.trim() });
    }
    this.writing = null;
  }

  /** The numbers are those of the turn so far. */
  used(u) {
    const old = this.usedNow ?? {};
    const more = (k) => Math.max(0, (u[k] ?? 0) - (old[k] ?? 0));
    const rec = { model: this.thread.meta.running ?? 'gemini', input: more('inputTokens'), output: more('outputTokens'), cacheRead: more('cachedReadTokens'), cacheWrite: more('cachedWriteTokens') };
    this.usedNow = { ...u };
    if (rec.input || rec.output || rec.cacheRead) this.thread.used(rec);
  }

  onTool(u) {
    const t = this.thread;
    const tool = { ...this.tools.get(u.toolCallId), ...Object.fromEntries(Object.entries(u).filter(([, v]) => v != null)) };
    this.tools.set(u.toolCallId, tool);
    this.done();
    const { name, rawInput: input = {} } = tool;
    if (['ask_question', 'manage_subagents', 'list_dir_cache'].includes(name)) return;
    if (name === 'invoke_subagent') return this.onSubagents(tool);
    if (this.isPlan(tool)) return;
    const status = STATUS[tool.status] ?? 'running';
    const step = describe(tool);
    const out = outputOf(tool);
    const failed = /^Command exited with code [1-9]/.test(out.raw);
    if (input.IsDaemon && status === 'done' && !failed) this.daemon = true;
    t.item({ id: u.toolCallId, type: 'tool', status: failed && status === 'done' ? 'error' : status, name, ...step, ...(step.patch ? count(step.patch) : {}), ...(status !== 'running' && step.kind !== 'read' && step.kind !== 'edit' ? { output: out.text || undefined } : {}), background: input.IsDaemon || undefined });
  }

  /** Its plans are files it asks you to look at. */
  isPlan(tool) {
    const { rawInput: input = {}, toolCallId } = tool;
    const file = tool.locations?.[0]?.path ?? input.Path ?? '';
    if (!input.ArtifactMetadata?.RequestFeedback && !/\/brain\/[^/]+\/implementation_plan\.md$/.test(file)) return false;
    if (tool.status === 'completed' && this.planned !== toolCallId) {
      this.planned = toolCallId;
      let text = input.Content;
      if (!text) {
        try {
          text = fs.readFileSync(file, 'utf8');
        } catch {
          return false;
        }
      }
      this.thread.proposePlan(text.trim(), { tool: toolCallId });
    }
    return true;
  }

  // --- subagents --------------------------------------------------------------------------

  onSubagents(tool) {
    const list = tool.rawInput?.Subagents ?? [tool.rawInput ?? {}];
    list.forEach((s, i) => {
      const id = i ? `${tool.toolCallId}.${i}` : tool.toolCallId;
      if (this.subs.has(id)) return tool.status === 'failed' && this.thread.item({ id, status: 'error', result: outputOf(tool).text });
      if (!s.Prompt && !s.Role) return;
      this.subs.set(id, { role: s.Role, type: s.TypeName, seen: 0 });
      this.thread.item({ id, type: 'subagent', status: 'running', title: s.Role || firstLine(s.Prompt, 70), kind: s.TypeName || 'agent', prompt: clip(s.Prompt, 20000), background: true });
    });
    this.looking ??= setInterval(() => this.look(), LOOK_MS);
  }

  look() {
    const open = [...this.subs].filter(([id]) => this.thread.items.get(id)?.status === 'running');
    if (!open.length) return void (clearInterval(this.looking), (this.looking = null));
    try {
      const dir = path.join(brain(), this.id, '.system_generated', 'subagents');
      const taken = new Set([...this.subs.values()].map((s) => s.conversation));
      const known = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) : [];
      const fresh = known.filter((k) => !taken.has(k.conversationId)).sort((a, b) => a.spawnStepIndex - b.spawnStepIndex);
      for (const [id, s] of open) {
        if (!s.conversation) {
          const at = fresh.findIndex((k) => k.subagentDescriptor?.role === s.role);
          if (at < 0) continue;
          s.conversation = fresh.splice(at, 1)[0].conversationId;
        }
        this.follow(id, s);
      }
    } catch (err) {
      log.debug(`agy subagents: ${err.message}`);
    }
  }

  /** What was added to the record of a subagent since the last look. */
  follow(id, s) {
    const t = this.thread;
    const file = path.join(brain(), path.basename(s.conversation), '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(file)) return;
    const steps = fs.readFileSync(file, 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l));
    let last = null;
    for (const step of steps.slice(s.seen)) {
      const at = `${s.conversation.slice(0, 8)}.${step.step_index}`;
      if (step.type !== 'PLANNER_RESPONSE') {
        // The result of the oldest call without one.
        const call = s.calls?.shift();
        if (call) t.item({ id: call, status: step.status === 'ERROR' ? 'error' : 'done', output: clip(String(step.content ?? '').replace(/^Created At: .*\n(Completed At: .*\n)?/, ''), 8000) });
        continue;
      }
      s.tokens = (s.tokens ?? 0) + (step.input_tokens ?? 0) + (step.cache_read_tokens ?? 0) + (step.output_tokens ?? 0);
      if (step.thinking?.trim()) t.item({ id: `${at}.t`, type: 'thinking', text: step.thinking.trim(), parent: id });
      if (step.content?.trim()) t.item({ id: `${at}.m`, type: 'text', text: step.content.trim(), parent: id });
      (step.tool_calls ?? []).forEach((c, i) => {
        const args = Object.fromEntries(Object.entries(c.args ?? {}).map(([k, v]) => [k, unquote(v)]));
        if (c.name === 'send_message') return void (s.said = args.Message);
        const d = describe({ name: c.name, rawInput: args });
        const item = `${at}.${i}`;
        t.item({ id: item, type: 'tool', status: 'running', parent: id, ...d });
        (s.calls ??= []).push(item);
        last = d.title;
      });
      if (!step.tool_calls?.length && step.status === 'DONE') s.ended = step.content ?? '';
      else s.ended = undefined;
    }
    s.seen = steps.length;
    if (last || s.tokens) t.item({ id, ...(last ? { last } : {}), tokens: s.tokens });
    if (s.ended !== undefined) t.item({ id, status: 'done', result: clip(s.said || s.ended, 20000), background: undefined });
  }
}

const unquote = (v) => {
  try {
    return typeof v === 'string' ? JSON.parse(v) : v;
  } catch {
    return v;
  }
};

function outputOf(tool) {
  const o = tool.rawOutput;
  const raw = typeof o === 'string' ? o : (o?.output ?? o?.combinedOutput ?? (tool.content ?? []).map((c) => c.content?.text ?? '').filter(Boolean).join('\n'));
  return { raw, text: raw.replace(/^Command exited with code \d+\.\n\n(Command output:\n)?/, '').replaceAll('\r\n', '\n').trimEnd() };
}

function describe({ name = '', kind, title, rawInput: i = {}, locations, content }) {
  const file = locations?.[0]?.path ?? i.Path ?? i.AbsolutePath ?? i.TargetFile;
  const diff = content?.find((c) => c.type === 'diff');
  if (/^(mcp_|call_mcp_tool)/.test(name)) {
    const { toolSummary, ServerName, ToolName, Arguments, ...args } = i;
    return { kind: 'mcp', title: ToolName ? `${ServerName}: ${ToolName}` : (toolSummary ?? title ?? name), detail: json(Arguments ?? args) };
  }
  if (i.CommandLine || kind === 'execute') return { kind: 'command', title: i.toolSummary || i.CommandLine || title, detail: i.CommandLine };
  if (kind === 'edit' || /^(edit|write|replace|create)_/.test(name)) return { kind: 'edit', title: file ?? title, path: file, patch: diff ? patchOf(diff.oldText, diff.newText) : patchOf(i.Target, i.Replacement ?? i.Content) };
  if (kind === 'read' || /^(read|view)_/.test(name)) return { kind: 'read', title: file ?? title, path: file };
  if (kind === 'search' || /search|grep|find|list_dir/.test(name)) return /web/.test(name) ? { kind: 'web', title: i.Query ?? i.query ?? title } : { kind: 'search', title: [i.Query ?? i.Pattern, i.SearchPath ?? i.Path ?? i.SearchDirectory].filter(Boolean).join('  in  ') || title };
  if (kind === 'fetch') return { kind: 'web', title: i.Url ?? title };
  const { toolSummary, ...args } = i;
  return { kind: 'tool', title: toolSummary || title || name, detail: json(args) };
}

const loginCode = (s) => (/auth|sign.?in|log.?in|credential/i.test(s) ? 'login' : null);
/** When a limit ends: "Resets in 86h9m25s". */
function resetOf(message) {
  const [, span] = /resets? in ((?:\d+[dhms]\s*)+)/i.exec(message) ?? [];
  if (!span) return null;
  const unit = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
  return Date.now() + [...span.matchAll(/(\d+)([dhms])/gi)].reduce((ms, [, n, u]) => ms + n * unit[u.toLowerCase()], 0);
}

const friendly = (s) => (loginCode(s) ? `Antigravity is not signed in on this server. ${s}` : s).slice(0, 2000);

export const antigravity = {
  id: 'agy',
  label: 'Antigravity',
  bin: 'agy',
  steer: true,
  plan: true,
  Driver: AntigravityDriver,
  modes: () => ['ask', 'edits', 'auto', 'full'],
  login: 'agy login',
  // It tells its commands only in a conversation, and asking for them would leave
  // an empty one behind each time. Until a thread has told them, these are known.
  basicCommands: [
    { name: 'compact', note: 'Compact the conversation now' },
    { name: 'goal', note: 'Run until the specified goal is completely finished' },
    { name: 'plan', note: 'Plan carefully before executing a task' },
    { name: 'schedule', note: 'Run an instruction on a schedule or once later' },
    { name: 'browser', note: 'Use a browser agent for web tasks' },
    { name: 'grill-me', note: 'Interview me to align on a plan' },
    { name: 'learn', note: 'Turn recent successes or corrections into skills or rules' },
    { name: 'usage', note: 'Show token usage and account quota' },
  ],

  async signedIn() {
    const u = await usage();
    return u ? u.status === 'SUCCESS' : null;
  },

  /** Its list has every model once per effort. */
  async models() {
    const r = await run('agy', ['models'], { timeoutMs: 30_000 });
    const models = new Map();
    for (const line of r.stdout.split('\n')) {
      const [, id, effort, label] = /^(\S+)-(low|medium|high|xhigh)\t(.+?)(?: \([^)]*\))?$/.exec(line.trim()) ?? [];
      if (!id) continue;
      const m = models.get(id) ?? { id, label, efforts: [] };
      m.efforts.push(effort);
      models.set(id, m);
    }
    const list = [...models.values()].map((m) => ({ ...m, efforts: EFFORTS.filter((e) => m.efforts.includes(e)) }));
    return list.length ? [{ id: '', label: 'Default', efforts: EFFORTS }, ...list] : [];
  },

  async limits() {
    const u = await usage();
    if (u?.status !== 'SUCCESS') throw new Error('Antigravity did not tell its limits');
    const limits = u.command.data.groups.flatMap((g) =>
      (g.buckets ?? []).map((b) => {
        const min = { '5h': 300, weekly: 10080 }[b.window];
        const own = /^gemini/i.test(g.name ?? b.id) ? '' : `:${(g.name ?? b.id).replace(/ models$/i, '')}`;
        return { id: min ? `${min}m${own}` : b.id, used: Math.round((1 - (b.remaining_fraction ?? 1)) * 1000) / 10, resetsAt: Date.parse(b.reset_time) || 0 };
      }),
    );
    return { limits };
  },
};

async function usage() {
  const r = await run('agy', ['usage', '--json'], { timeoutMs: 30_000 });
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}
