// OpenCode through `opencode serve`: HTTP for what it should do, one stream of
// events for what happens. One server per thread, on this machine only and
// behind a password of its own.

import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { commandIn } from '../commands.js';
import { agentEnv, clip, log, newId, which } from '../util.js';
import { bare, count, endProcess, firstLine, json, patchOf, startAgent } from './common.js';

const RISKY = ['bash', 'edit', 'task', 'webfetch', 'websearch', 'codesearch', 'external_directory', 'doom_loop', 'skill'];
const rule = (permission, action, pattern = '*') => ({ permission, pattern, action });
const TODO = { pending: 'open', in_progress: 'running', completed: 'done', cancelled: 'done' };
const STATUS = { pending: 'running', running: 'running', completed: 'done', error: 'error' };
const OUTPUT_MS = 700; // the output of a running command is passed on this often

/**
 * What a session may do. A subagent's session takes over only what is denied, so
 * the denials come first: until it has these rules too, it may do nothing.
 */
export function rules({ mode, own = false }) {
  if (own) return [rule('*', 'deny'), ...RISKY.map((p) => rule(p, 'deny')), rule('read', 'allow'), rule('vicar_*', 'allow')];
  if (mode === 'full') return [rule('*', 'allow'), rule('external_directory', 'allow')];
  return [
    rule('*', 'deny'),
    ...RISKY.map((p) => rule(p, 'deny')),
    rule('*', 'ask'),
    ...RISKY.map((p) => rule(p, 'ask')),
    ...['read', 'glob', 'grep', 'list', 'lsp', 'todowrite', 'todoread', 'question', 'plan_enter', 'plan_exit', 'task'].map((p) => rule(p, 'allow')),
    rule('read', 'ask', '*.env'),
    rule('read', 'ask', '*.env.*'),
    rule('read', 'allow', '*.env.example'),
    ...(mode === 'edits' ? [rule('edit', 'allow')] : []),
  ];
}

/** A server of its own; `api(method, path, body)`. */
export async function serve(cwd, { config = null, pure = false, onExit = () => {} } = {}) {
  const password = randomBytes(24).toString('hex');
  const child = startAgent('opencode', ['serve', '--port', '0', '--hostname', '127.0.0.1', ...(pure ? ['--pure'] : [])], { cwd, env: agentEnv({ OPENCODE_SERVER_PASSWORD: password, ...(config ? { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } : {}) }) });
  child.stdin.end();
  let out = '';
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('OpenCode did not start in time')), 45_000);
    const see = (d) => {
      out = (out + d).slice(-4000);
      const url = /listening on (http:\/\/\S+)/.exec(out)?.[1];
      if (url) (clearTimeout(timer), resolve(url));
    };
    child.stdout.setEncoding('utf8').on('data', see);
    child.stderr.setEncoding('utf8').on('data', see);
    child.on('error', (err) => (clearTimeout(timer), reject(err)));
    child.on('close', () => (clearTimeout(timer), reject(new Error(out.trim().split('\n').at(-1) || 'OpenCode ended')), onExit(out)));
  }).catch((err) => {
    endProcess(child);
    throw err;
  });
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, 'content-type': 'application/json' };
  const api = async (method, path, body, { signal } = {}) => {
    const r = await fetch(base + path, { method, headers, signal, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    const data = text ? JSON.parse(text) : null;
    if (!r.ok) throw Object.assign(new Error(data?.data?.message ?? data?.message ?? `OpenCode answered ${r.status}`), { status: r.status });
    return data;
  };
  const events = async (onEvent, signal) => {
    const r = await fetch(`${base}/event`, { headers, signal });
    let buf = '';
    const decoder = new TextDecoder();
    for await (const chunk of r.body) {
      buf += decoder.decode(chunk, { stream: true });
      for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
        const data = buf.slice(0, i).split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n');
        if (data) onEvent(JSON.parse(data));
      }
    }
  };
  return { api, events, close: () => endProcess(child) };
}

export class OpenCodeDriver {
  constructor(thread, { mcp = null } = {}) {
    this.thread = thread;
    this.mcp = mcp;
    this.roles = new Map(); // message id -> role
    this.parts = new Map(); // part id -> its item's id and type
    this.subs = new Map(); // session of a subagent -> item id
    this.counted = new Set(); // messages whose tokens are noted
    this.shown = new Map(); // item id -> when its output was passed on last
  }

  async open() {
    const { meta } = this.thread;
    const config = this.mcp ? { mcp: Object.fromEntries(Object.entries(this.mcp).map(([k, s]) => [k, { type: 'local', command: [s.command, ...(s.args ?? [])], environment: s.env ?? {}, enabled: true, timeout: 960_000 }])) } : null;
    const server = await serve(meta.cwd, { config, onExit: () => this.gone(server) });
    if (this.closed) return server.close();
    this.server = server;
    this.stream = new AbortController();
    const live = new Promise((resolve, reject) => {
      server.events((e) => (e.type === 'server.connected' ? resolve() : this.onEvent(e)), this.stream.signal).then(() => this.lost(server), (err) => (reject(err), this.lost(server, err)));
    });
    await live;
    this.applied = rules({ mode: meta.mode, own: Boolean(this.mcp) });
    let session = null;
    if (meta.session) {
      session = await server.api('PATCH', `/session/${meta.session}`, { permission: this.applied }).catch((err) => {
        if (err.status !== 404) throw err;
        this.thread.notice('OpenCode no longer has this conversation. It goes on without what was said before.', { level: 'warn' });
      });
    }
    session ??= await server.api('POST', '/session', { permission: this.applied });
    this.id = session.id;
    this.appliedMode = meta.mode;
    this.thread.session(this.id);
    if (!this.mcp) this.looked = server.api('GET', '/command').then((c) => this.thread.setCommands(commandsFrom(c)), (err) => log.info(`opencode commands: ${err.message}`));
    this.windows = {};
    server.api('GET', '/config/providers').then((c) => c.providers.forEach((p) => Object.values(p.models).forEach((m) => (this.windows[`${p.id}/${m.id}`] = m.limit?.context))), () => {});
  }

  /** Another conversation in the same server. */
  async fresh() {
    if (!this.server) return;
    const { id } = await this.server.api('POST', '/session', { permission: this.applied });
    this.id = id;
    this.subs.clear();
    this.thread.session(id);
  }

  gone(server) {
    if (this.closed || this.server !== server) return;
    this.server = this.opening = null;
    this.thread.exited(this.thread.turn ? 'OpenCode ended unexpectedly' : null);
  }

  lost(server, err) {
    if (this.closed || this.server !== server) return;
    log.info(`opencode events: ${err?.message ?? 'ended'}`);
    server.close();
  }

  async send({ text }) {
    if (!which('opencode')) throw Object.assign(new Error('OpenCode is not installed on this server'), { code: 'missing' });
    await (this.opening ??= this.open().catch((err) => ((this.opening = null), this.server?.close(), Promise.reject(err))));
    await this.configure();
    this.error = null;
    this.stopping = false;
    this.planning = this.thread.meta.plan;
    const { name, args } = this.mcp ? {} : (commandIn(text) ?? {});
    if (name) await this.looked; // the first message may be one of them
    if (!this.thread.turn || !this.server) return; // stopped meanwhile
    if (COMPACT.some((c) => c.name === name || c.aliases.includes(name))) return this.summarize();
    if (name && this.thread.commands.some((c) => c.name === name)) {
      const model = this.thread.meta.model;
      this.server.api('POST', `/session/${this.id}/command`, { command: name, arguments: args, agent: this.agent(), ...(model ? { model } : {}), ...(this.thread.meta.effort ? { variant: this.thread.meta.effort } : {}) }).catch((err) => this.thread.turn && this.fail(err));
      return;
    }
    await this.prompt(text);
  }

  agent = () => (this.thread.meta.plan ? 'plan' : 'build');

  prompt(text) {
    const { meta } = this.thread;
    const slash = meta.model.indexOf('/');
    return this.server.api('POST', `/session/${this.id}/prompt_async`, {
      agent: this.agent(),
      parts: [{ type: 'text', text }],
      ...(slash > 0 ? { model: { providerID: meta.model.slice(0, slash), modelID: meta.model.slice(slash + 1) } } : {}),
      ...(meta.effort ? { variant: meta.effort } : {}),
      ...(this.mcp ? { system: meta.system } : {}),
    });
  }

  /** It reads new messages between its steps. */
  async steer({ text }) {
    await this.prompt(text);
  }

  async interrupt() {
    this.stopping = true;
    await this.server?.api('POST', `/session/${this.id}/abort`);
  }

  async stopAgent(itemId) {
    const session = [...this.subs].find(([, id]) => id === itemId)?.[0];
    if (!session || this.thread.items.get(itemId)?.status !== 'running') throw new Error('This subagent is no longer running');
    await this.server.api('POST', `/session/${session}/abort`);
  }

  async compact() {
    if (!this.server) return this.thread.send({ text: '/compact' });
    this.thread.turnStarted();
    this.summarize();
  }

  summarize() {
    const model = this.thread.meta.model || this.model || this.thread.meta.running || '';
    const slash = model.indexOf('/');
    if (slash < 0) throw new Error('There is nothing to compact yet');
    this.server.api('POST', `/session/${this.id}/summarize`, { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) }).catch((err) => this.thread.turn && this.fail(err));
  }

  async configure() {
    const { mode } = this.thread.meta;
    if (!this.server || !this.id || mode === this.appliedMode) return;
    this.applied = rules({ mode, own: Boolean(this.mcp) });
    this.appliedMode = mode;
    for (const id of [this.id, ...this.subs.keys()]) await this.server.api('PATCH', `/session/${id}`, { permission: this.applied });
  }

  close() {
    this.closed = true;
    this.stream?.abort();
    this.server?.close();
    this.server = null;
  }

  // --- events ------------------------------------------------------------------------

  onEvent({ type, properties: p }) {
    try {
      const session = p.sessionID ?? p.info?.sessionID ?? p.part?.sessionID;
      if (type === 'session.created' && p.info.parentID) return this.onChild(p.info);
      const parent = session === this.id ? undefined : this.subs.get(session);
      if (session && session !== this.id && !parent) return;
      this[HANDLERS[type]]?.(p, parent, session);
    } catch (err) {
      log.warn(`opencode ${type}: ${err.stack}`);
    }
  }

  onChild(info) {
    const parent = info.parentID === this.id ? undefined : this.subs.get(info.parentID);
    if (info.parentID !== this.id && !parent) return;
    // The card of the call that started it, if that is there already.
    const waiting = [...this.thread.items.values()].find((i) => i.type === 'subagent' && i.status === 'running' && !i.session && (i.parent ?? undefined) === parent);
    const id = waiting?.id ?? `sub.${info.id}`;
    this.subs.set(info.id, id);
    this.thread.item({ id, type: 'subagent', status: 'running', session: info.id, parent, ...(waiting ? {} : { title: info.title?.replace(/ \(@.* subagent\)$/, '') || 'Subagent', kind: info.agent ?? 'agent' }) });
    const denied = (info.permission ?? []).filter((r) => r.action === 'deny');
    this.server?.api('PATCH', `/session/${info.id}`, { permission: [...this.applied, ...denied] }).catch((err) => log.warn(`opencode subagent rules: ${err.message}`));
  }

  onStatus({ status }, parent) {
    if (status.type === 'busy' && !parent) this.thread.turnStarted();
    // One with an `action` does not pass by itself: a used up quota, a missing payment.
    if (status.type === 'retry' && (status.attempt > 1 || status.action)) this.thread.item({ id: `${this.thread.turn?.id}-retry`, type: 'notice', level: 'warn', text: `${clip(status.message, 500).replace(/[^.!?]$/, '$&.')} Trying again.` });
  }

  onIdle(_p, parent, session) {
    if (parent) {
      const item = this.thread.items.get(parent);
      if (item?.status === 'running' && !item.call) this.thread.item({ id: parent, status: 'done' });
      return;
    }
    if (session !== this.id || !this.thread.turn) return;
    if (this.stopping) return void this.thread.turnEnded({ state: 'interrupted' });
    if (this.error) return void this.fail(this.error);
    // Its plan is the answer it gives in plan mode.
    const answer = this.thread.items.get(this.answer);
    if (this.planning && answer?.turn === this.thread.turn.id && /^\s*(#|\d+\.|[-*] )/m.test(answer.text)) {
      this.thread.item({ id: answer.id, hidden: true });
      this.thread.proposePlan(answer.text);
    }
    this.thread.turnEnded({ state: 'done' });
  }

  onError({ error }, parent) {
    if (!parent && error && error.name !== 'MessageAbortedError') this.error = new Error(error.data?.message ?? error.name);
    if (!parent && error?.name === 'ProviderAuthError') this.error.code = 'login';
    if (!parent && error?.data?.statusCode === 429) this.error.code = 'limit';
  }

  fail(err) {
    this.error = null;
    this.thread.turnEnded({ state: 'error', error: clip(err.message, 2000), code: err.code ?? null });
  }

  onMessage({ info }, parent) {
    this.roles.set(info.id, info.role);
    if (info.role !== 'assistant') return;
    const model = `${info.providerID}/${info.modelID}`;
    if (!parent) this.model = this.thread.meta.running = model;
    if (!info.time.completed || this.counted.has(info.id)) return;
    this.counted.add(info.id);
    const { input, output, reasoning = 0, cache } = info.tokens;
    if (input || output || cache.read) this.thread.used({ model: info.modelID, input, output: output + reasoning, cacheRead: cache.read, cacheWrite: cache.write, cost: info.cost });
    const total = input + output + reasoning + cache.read + cache.write;
    if (!parent && total) this.thread.context(total, this.windows?.[model]);
  }

  onPart({ part }, parent) {
    const t = this.thread;
    if (part.type === 'tool') return this.onTool(part, parent);
    if (part.type === 'compaction') return t.item({ id: part.id, type: 'compaction', auto: part.auto });
    const type = { text: 'text', reasoning: 'thinking' }[part.type];
    if (!type || part.synthetic || part.ignored || this.roles.get(part.messageID) !== 'assistant') return;
    const done = Boolean(part.time?.end);
    const known = this.parts.has(part.id);
    this.parts.set(part.id, type);
    if (done && !part.text.trim()) return known && t.items.has(part.id) && t.item({ id: part.id, text: '', streaming: undefined, hidden: true });
    if (!known || done) t.item({ id: part.id, type, text: part.text, streaming: done ? undefined : true, parent });
    if (done && type === 'text' && !parent) this.answer = part.id;
  }

  onDelta({ partID, field, delta }) {
    if (field === 'text' && this.parts.has(partID)) this.thread.delta(partID, 'text', delta);
  }

  onTool(part, parent) {
    const { state, tool, id } = part;
    const input = state.input ?? {};
    if (['question', 'todowrite', 'todoread'].includes(tool) || (state.status === 'pending' && !Object.keys(input).length)) return;
    const t = this.thread;
    const status = STATUS[state.status];
    if (tool === 'task') {
      const child = state.metadata?.sessionId;
      if (child && !this.subs.has(child)) this.subs.set(child, id);
      const result = /<task_result>\n?([\s\S]*?)\n?<\/task_result>/.exec(state.output ?? '')?.[1] ?? state.output ?? state.error;
      return t.item({ id: this.subs.get(child) ?? id, type: 'subagent', call: part.callID, status, parent, session: child, title: input.description || firstLine(input.prompt, 70) || 'Subagent', kind: input.subagent_type ?? 'agent', prompt: clip(input.prompt, 20000), ...(result ? { result: clip(result, 20000) } : {}) });
    }
    const output = state.output ?? state.error ?? state.metadata?.output;
    if (status === 'running' && t.items.has(id) && Date.now() - (this.shown.get(id) ?? 0) < OUTPUT_MS) return;
    this.shown.set(id, Date.now());
    const step = describe(tool, input, state);
    t.item({ id, type: 'tool', status, name: tool, parent, ...step, ...(step.patch ? count(step.patch) : {}), ...(output && !['read', 'edit'].includes(step.kind) ? { output } : state.error ? { output: state.error } : {}) });
  }

  onTodos({ todos }, parent) {
    if (!parent) this.thread.todos(todos.map((x) => ({ text: x.content, status: TODO[x.status] ?? 'open' })));
  }

  onCompacted(_p, parent) {
    if (!parent && ![...this.thread.items.values()].some((i) => i.type === 'compaction' && i.turn === this.thread.turn?.id)) this.thread.item({ id: newId('n_'), type: 'compaction' });
  }

  async onPermission(p, parent) {
    const { permission, patterns, metadata: m = {}, always } = p;
    const step = describe(permission, { ...m, filePath: m.filepath ?? m.filePath, command: m.command ?? patterns[0], pattern: patterns.join(', '), url: m.url ?? patterns[0] }, { metadata: m });
    const reply = await this.thread.ask({ kind: 'approval', what: step.kind, title: permission === 'external_directory' ? patterns.join(', ') : step.title, detail: step.detail, path: step.path, patch: step.patch, reason: permission === 'external_directory' ? 'Outside of the project folder' : undefined, always: Boolean(always?.length), parent });
    const answer = !reply || reply.decision === 'deny' ? { reply: 'reject', ...(reply?.message ? { message: reply.message } : {}) } : { reply: reply.decision === 'always' ? 'always' : 'once' };
    if (reply?.decision === 'deny' && !reply.message) this.stopping = true;
    await this.server?.api('POST', `/permission/${p.id}/reply`, answer).catch((err) => log.info(`opencode: ${err.message}`));
  }

  async onQuestion(p, parent) {
    const questions = p.questions.map((q) => ({ question: q.question, header: q.header, multi: Boolean(q.multiple), options: q.options }));
    const reply = await this.thread.ask({ kind: 'question', title: questions[0]?.question ?? '', questions, parent });
    const path = `/question/${p.id}/${reply ? 'reply' : 'reject'}`;
    await this.server?.api('POST', path, reply ? { answers: questions.map((q) => [reply.answers[q.question]].flat()) } : {}).catch((err) => log.info(`opencode: ${err.message}`));
  }
}

const COMPACT = [{ name: 'compact', aliases: ['summarize'], note: 'Free up context by summarizing the conversation so far' }];

/** Its "/" commands and skills in the words of Vicar. */
const commandsFrom = (list) => [...COMPACT, ...(list ?? []).map((c) => ({ name: c.name, note: c.description, hint: c.hints?.length ? '[arguments]' : undefined, skill: c.source === 'skill' }))];

const HANDLERS = {
  'session.status': 'onStatus',
  'session.idle': 'onIdle',
  'session.error': 'onError',
  'session.compacted': 'onCompacted',
  'message.updated': 'onMessage',
  'message.part.updated': 'onPart',
  'message.part.delta': 'onDelta',
  'todo.updated': 'onTodos',
  'permission.asked': 'onPermission',
  'question.asked': 'onQuestion',
};

function describe(tool, i, state = {}) {
  const file = i.filePath ?? i.path;
  const diff = state.metadata?.diff;
  switch (tool) {
    case 'bash':
      return { kind: 'command', title: i.description || i.command || '', detail: i.command };
    case 'edit':
    case 'write':
    case 'patch':
    case 'multiedit':
    case 'apply_patch':
      return { kind: 'edit', title: file ?? state.title ?? 'Change files', path: file, patch: diff ? bare(diff) : tool === 'write' ? patchOf('', i.content) : i.oldString !== undefined ? patchOf(i.oldString, i.newString) : i.patchText };
    case 'read':
      return { kind: 'read', title: file, path: file };
    case 'glob':
    case 'grep':
    case 'list':
      return { kind: 'search', title: [i.pattern, i.path].filter(Boolean).join('  in  ') || tool };
    case 'webfetch':
      return { kind: 'web', title: i.url };
    case 'websearch':
    case 'codesearch':
      return { kind: 'web', title: i.query };
    case 'skill':
      return { kind: 'skill', title: i.name };
    default:
      return { kind: tool.includes('_') ? 'mcp' : 'tool', title: state.title || tool.replace('_', ': '), detail: json(i) };
  }
}

export const opencode = {
  id: 'opencode',
  label: 'OpenCode',
  bin: 'opencode',
  steer: true,
  plan: true,
  Driver: OpenCodeDriver,
  modes: () => ['ask', 'edits', 'full'],
  login: 'opencode auth login',

  // It has free models that need no account.
  signedIn: async () => true,

  /** A look only: no plugins of the folder run for it. */
  async commands(cwd) {
    const server = await serve(cwd, { pure: true });
    try {
      return commandsFrom(await server.api('GET', '/command'));
    } finally {
      server.close();
    }
  },

  async models() {
    const server = await serve(os.tmpdir());
    try {
      const { providers, default: preset } = await server.api('GET', '/config/providers');
      const list = providers.flatMap((p) => Object.values(p.models).filter((m) => m.status !== 'deprecated' && m.capabilities?.toolcall !== false).map((m) => ({ id: `${p.id}/${m.id}`, label: m.name, note: p.name, efforts: Object.keys(m.variants ?? {}) })));
      const own = Object.entries(preset ?? {})[0];
      return [{ id: '', label: 'Default', note: own ? 'The model set in OpenCode, or the one used last' : '', efforts: [] }, ...list.slice(0, 200)];
    } finally {
      server.close();
    }
  },
};
