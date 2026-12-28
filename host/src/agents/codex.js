// Codex through `codex app-server`, the same interface its own apps use. One
// process per thread, which stays between turns and is resumed by its thread id.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandIn } from '../commands.js';
import { clip, log, run, which } from '../util.js';
import { Recording } from '../past.js';
import { Rpc, count, bare, firstLine, formQuestions, json, patchOf, startAgent } from './common.js';

const CLIENT = { clientInfo: { name: 'vicar', title: 'Vicar', version: '1' }, capabilities: { experimentalApi: true } };
const WRITE = { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
// "Auto": a second model looks at what goes beyond the folder, and asks you when unsure.
const MODES = {
  ask: { approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false } },
  edits: { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write', sandboxPolicy: WRITE },
  auto: { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write', sandboxPolicy: WRITE },
  full: { approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } },
};
const STATUS = { inProgress: 'running', completed: 'done', failed: 'error', declined: 'stopped', interrupted: 'stopped' };
const TODO = { pending: 'open', inProgress: 'running', completed: 'done' };
const LIMIT = ['usageLimitExceeded', 'rateLimitExceeded', 'sessionBudgetExceeded'];
const text = (t) => [{ type: 'text', text: t, text_elements: [] }];

// What its terminal offers and its interface can do. The model, plan mode and a new start are Vicar's (commands.js).
const COMMANDS = [
  { name: 'compact', note: 'Free up context by summarizing the conversation so far' },
  { name: 'review', hint: '[what to look at]', note: 'Review the changes that are not committed, or what you name' },
  { name: 'goal', hint: '<objective> | pause | resume | clear', note: 'Set a goal it keeps working toward until it is done' },
  { name: 'init', note: 'Write an AGENTS.md with instructions for this project' },
];
const INIT = `Write a file AGENTS.md in this folder: a short guide for coding agents that work in this repository. If there is one already, change nothing and say so.
Look at the project first. Then cover, as far as it applies here: how it is laid out, the commands to build, run and test it, its code style and naming, how tests are written, and what its history shows about commits and pull requests. Keep it under 400 words, concrete and specific to this repository, in Markdown with clear headings.`;
const skillsFrom = (r) => (r?.data ?? []).flatMap((d) => d.skills ?? []).filter((s) => s.enabled !== false);
const commandsFrom = (skills) => [...COMMANDS, ...skills.map((s) => ({ name: s.name, note: s.interface?.shortDescription || s.shortDescription || s.description, skill: true, dollar: true }))];

export class CodexDriver {
  constructor(thread, { mcp = null, via = null } = {}) {
    this.thread = thread;
    this.ctx = { mcp, via };
    this.turns = new Map(); // Codex thread id -> its running turn
    this.subs = new Map(); // Codex thread id of a subagent -> item id
    this.files = new Map(); // item id -> its file changes, for the question about them
    this.live = new Set(); // subagents at work
    this.skills = [];
  }

  mode() {
    const { mode } = this.thread.meta;
    const { mcp, via } = this.ctx;
    // Vicar's own agent may look and use Vicar's tools, nothing else.
    if (mcp) return { ...MODES.ask, approvalPolicy: 'never' };
    const m = MODES[mode] ?? MODES.auto;
    // Its sandbox would cut off the connection to the other machine.
    return via ? { ...m, sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } } : m;
  }

  async open() {
    const { meta } = this.thread;
    const { mcp, via } = this.ctx;
    const child = startAgent('codex', ['app-server'], { cwd: meta.cwd, via });
    const rpc = (this.rpc = new Rpc(child, {
      request: (m, p) => this.onRequest(m, p),
      notify: (m, p) => this.onNotify(m, p),
      exit: (message) => this.gone(rpc, message),
    }));
    await rpc.call('initialize', CLIENT, 30_000);
    rpc.notify('initialized');
    const m = this.mode();
    this.applied = m;
    const params = {
      cwd: meta.cwd,
      approvalPolicy: m.approvalPolicy,
      approvalsReviewer: m.approvalsReviewer,
      sandbox: m.sandbox,
      ...(meta.model ? { model: meta.model } : {}),
      ...(mcp ? { baseInstructions: meta.system, config: { mcp_servers: Object.fromEntries(Object.entries(mcp).map(([k, v]) => [k, { ...v, default_tools_approval_mode: 'approve', tool_timeout_sec: 960 }])) } } : {}),
    };
    const r = await this.enter(rpc, meta, params);
    this.id = r.thread.id;
    this.model = r.model ?? meta.model;
    this.thread.meta.running = this.model;
    this.thread.session(this.id);
    this.looked = mcp ? null : this.lookForSkills(rpc);
  }

  async lookForSkills(rpc) {
    try {
      this.skills = skillsFrom(await rpc.call('skills/list', { cwds: [this.thread.meta.cwd] }, 10_000));
    } catch (err) {
      log.info(`codex skills: ${err.message}`);
    }
    if (this.rpc === rpc) this.thread.setCommands(commandsFrom(this.skills));
  }

  /** A skill is named with "$" and goes along by its path; "/" at the start does as well here. */
  async input(message) {
    if (this.ctx.mcp || !/(^\s*\/|\$)\S/.test(message)) return text(message);
    await this.looked;
    const c = commandIn(message);
    const words = c && this.skills.some((s) => s.name === c.name) ? `$${c.name} ${c.args}`.trim() : message;
    const named = new Set([...words.matchAll(/(?:^|[\s(])\$([\w:.-]*[\w-])/g)].map((m) => m[1]));
    return [...text(words), ...this.skills.filter((s) => named.has(s.name)).map((s) => ({ type: 'skill', name: s.name, path: s.path }))];
  }

  /** One of COMMANDS. Gives what to send instead, or null when Codex has it. */
  async command({ name, args }) {
    const threadId = this.id;
    const given = args.trim();
    if (name === 'init') return INIT;
    if (name === 'compact') await this.startCompacting();
    else if (name === 'review') {
      const { turn } = await this.rpc.call('review/start', { threadId, target: given ? { type: 'custom', instructions: given } : { type: 'uncommittedChanges' } });
      this.turns.set(this.id, turn.id);
    } else {
      const status = { pause: 'paused', resume: 'active' }[given];
      let goal = null;
      if (given === 'clear') await this.rpc.call('thread/goal/clear', { threadId });
      else if (given) ({ goal } = await this.rpc.call('thread/goal/set', { threadId, ...(status ? { status } : { objective: given, status: 'active' }) }));
      else ({ goal } = await this.rpc.call('thread/goal/get', { threadId }));
      // An active goal starts a turn by itself.
      if (given && goal?.status === 'active') return null;
      this.thread.notice(goal ? `Goal (${goal.status}): ${goal.objective}` : given ? 'The goal is cleared.' : 'There is no goal. Set one with /goal <objective>.');
      await this.thread.turnEnded({ state: 'done' });
    }
    return null;
  }

  async enter(rpc, meta, params) {
    if (meta.session) {
      try {
        return await rpc.call('thread/resume', { ...params, threadId: meta.session, excludeTurns: true });
      } catch (err) {
        if (!/no rollout|not found|unknown thread/i.test(err.message)) throw err;
        this.thread.notice('Codex no longer has this conversation. It goes on without what was said before.', { level: 'warn' });
      }
    }
    return rpc.call('thread/start', params);
  }

  gone(rpc, message) {
    if (this.closed || this.rpc !== rpc) return;
    this.rpc = null;
    this.opening = null;
    this.thread.exited(this.thread.turn ? friendly(message) : null);
  }

  async send({ text: message }) {
    if (!which('codex')) throw Object.assign(new Error('Codex is not installed on this server'), { code: 'missing' });
    await (this.opening ??= this.open().catch((err) => {
      this.rpc?.close();
      this.rpc = this.opening = null;
      throw Object.assign(new Error(friendly(err.message)), { code: loginCode(err.message) });
    }));
    const { meta } = this.thread;
    this.stopping = false;
    const c = this.ctx.mcp ? null : commandIn(message);
    if (c && COMMANDS.some((x) => x.name === c.name)) {
      message = await this.command(c);
      if (message === null) return void (this.stopping && (await this.interrupt()));
    }
    const m = this.mode();
    const changed = m.sandbox !== this.applied.sandbox;
    this.applied = m;
    const model = meta.model || this.model;
    const { turn } = await this.rpc.call('turn/start', {
      threadId: this.id,
      input: await this.input(message),
      approvalPolicy: m.approvalPolicy,
      approvalsReviewer: m.approvalsReviewer,
      ...(changed ? { sandboxPolicy: m.sandboxPolicy } : {}),
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.effort ? { effort: meta.effort } : {}),
      ...(model && !this.ctx.mcp ? { collaborationMode: { mode: meta.plan ? 'plan' : 'default', settings: { model, reasoning_effort: meta.effort || null, developer_instructions: null } } } : {}),
    });
    this.turns.set(this.id, turn.id);
    if (this.stopping) await this.interrupt();
  }

  async steer({ text: message }) {
    const expectedTurnId = this.turns.get(this.id);
    if (!expectedTurnId) throw new Error('Codex is not ready for that yet');
    await this.rpc.call('turn/steer', { threadId: this.id, expectedTurnId, input: await this.input(message) });
  }

  async interrupt() {
    const turnId = this.turns.get(this.id);
    // Otherwise it would go on toward its goal with a new turn.
    if (this.goal === 'active') await this.rpc?.call('thread/goal/set', { threadId: this.id, status: 'paused' }, 3000).catch((err) => log.info(`goal: ${err.message}`));
    if (turnId) await this.rpc?.call('turn/interrupt', { threadId: this.id, turnId }, 5000);
    else this.stopping = true; // as soon as it has begun
  }

  async stopAgent(itemId) {
    const threadId = [...this.subs].find(([, id]) => id === itemId)?.[0];
    const turnId = this.turns.get(threadId);
    if (!turnId) throw new Error('This subagent is no longer running');
    await this.rpc.call('turn/interrupt', { threadId, turnId });
  }

  async compact() {
    if (!this.rpc) return this.thread.send({ text: '/compact' });
    this.thread.turnStarted();
    await this.startCompacting();
  }

  async startCompacting() {
    this.compacting = true;
    await this.rpc.call('thread/compact/start', { threadId: this.id });
  }

  // Mode, model and effort go with every turn.
  async configure() {}

  get busy() {
    return this.live.size > 0;
  }

  close() {
    this.closed = true;
    this.rpc?.close();
    this.rpc = null;
  }

  // --- what Codex asks -------------------------------------------------------------

  /** `turnId` and `itemId` together name an item; Codex counts per turn. */
  itemId = (p, id = p.itemId ?? p.item?.id) => `${p.turnId ?? this.turns.get(p.threadId) ?? 'x'}.${id}`;
  parent = (p) => (p.threadId === this.id || !this.id ? undefined : this.subs.get(p.threadId));

  async onRequest(method, p) {
    const parent = this.parent(p);
    const approval = (item) => this.thread.ask({ kind: 'approval', parent, reason: p.reason ?? undefined, ...item });
    if (method === 'item/commandExecution/requestApproval') {
      const command = unwrap(p.command) || p.networkApprovalContext?.host || 'Network access';
      const amend = p.proposedExecpolicyAmendment;
      const decision = await this.decide(approval({ title: command, detail: command, what: 'command', always: true, tool: this.itemId(p) }), p);
      return { decision: decision === 'always' ? (amend ? { acceptWithExecpolicyAmendment: { execpolicy_amendment: amend } } : 'acceptForSession') : { allow: 'accept', deny: 'decline', stop: 'cancel' }[decision] };
    }
    if (method === 'item/fileChange/requestApproval') {
      const changes = this.files.get(this.itemId(p)) ?? [];
      const decision = await this.decide(approval({ title: changes.map((c) => c.path).join(', ') || p.grantRoot || 'Change files', what: 'edit', path: changes[0]?.path, patch: clip(changes.map(patchFrom).join('\n'), 40000) || undefined, always: true, tool: this.itemId(p) }), p);
      return { decision: { allow: 'accept', always: 'acceptForSession', deny: 'decline', stop: 'cancel' }[decision] };
    }
    if (method === 'item/permissions/requestApproval') {
      const wanted = [p.permissions.network && 'network access', ...(p.permissions.fileSystem?.write ?? []).map((f) => `write ${f}`), ...(p.permissions.fileSystem?.read ?? []).map((f) => `read ${f}`)].filter(Boolean);
      const decision = await this.decide(approval({ title: wanted.join(', ') || 'More permissions', what: 'tool', detail: json(p.permissions), always: true }), p);
      const granted = Object.fromEntries(Object.entries(p.permissions).filter(([, v]) => v));
      return ['allow', 'always'].includes(decision) ? { permissions: granted, scope: decision === 'always' ? 'session' : 'turn' } : { permissions: {}, scope: 'turn' };
    }
    if (method === 'item/tool/requestUserInput') {
      const reply = await this.thread.ask({ kind: 'question', title: p.questions[0]?.question ?? '', parent, questions: p.questions.map((q) => ({ question: q.question, header: q.header, options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description })) })) });
      return { answers: Object.fromEntries(p.questions.map((q) => [q.id, { answers: reply ? [reply.answers[q.question]].flat() : [] }])) };
    }
    if (method === 'mcpServer/elicitation/request') return this.onForm(p, parent);
    throw Object.assign(new Error(`${method} is not supported`), { code: -32601 });
  }

  /** The decision; words that come with a refusal reach Codex as your next remark. */
  async decide(asked, p) {
    const reply = await asked;
    if (!reply) return 'stop';
    if (reply.decision !== 'deny') return reply.decision;
    if (!reply.message) return 'stop';
    const expectedTurnId = p.turnId ?? this.turns.get(p.threadId);
    setTimeout(() => this.rpc?.call('turn/steer', { threadId: p.threadId, expectedTurnId, input: text(`The user declined this and said: ${reply.message}`) }).catch((err) => log.info(`steer: ${err.message}`)), 0);
    return 'deny';
  }

  async onForm(p, parent) {
    if (p.mode === 'url') return { action: 'decline', content: null, _meta: null };
    const form = formQuestions(p.requestedSchema);
    if (!form.questions.length) {
      const reply = await this.thread.ask({ kind: 'approval', what: 'mcp', title: p.message ?? p.title ?? p.serverName, always: false, parent });
      return { action: reply?.decision === 'allow' ? 'accept' : reply ? 'decline' : 'cancel', content: reply?.decision === 'allow' ? {} : null, _meta: null };
    }
    const reply = await this.thread.ask({ kind: 'question', title: p.message ?? form.questions[0].question, questions: form.questions, parent });
    return reply ? { action: 'accept', content: form.content(reply.answers), _meta: null } : { action: 'cancel', content: null, _meta: null };
  }

  // --- what Codex reports -----------------------------------------------------------

  onNotify(method, p) {
    const t = this.thread;
    const main = p.threadId === this.id;
    const parent = this.parent(p);
    // Of a thread nobody told about yet, or one that is not part of this conversation.
    if (this.id && p.threadId && !main && !parent && method !== 'thread/started') return;
    switch (method) {
      case 'thread/started':
        return p.thread.parentThreadId && this.onChild(p.thread.id, { title: p.thread.agentNickname || p.thread.agentRole || undefined, kind: p.thread.agentRole || undefined, model: p.thread.model ?? undefined, parent: p.thread.parentThreadId === this.id ? undefined : this.subs.get(p.thread.parentThreadId) });
      case 'turn/started':
        // A review reports a turn inside of its own; only the outer one can be stopped.
        this.turns.set(p.threadId, (main && p.turn.rootTurnId) || p.turn.id);
        if (main || !this.id) t.turnStarted();
        else this.sub(p.threadId, { status: 'running' });
        return;
      case 'turn/completed':
        this.turns.delete(p.threadId);
        return main ? this.onEnd(p.turn) : this.sub(p.threadId, { status: STATUS[p.turn.status] ?? 'done', result: this.said?.get(p.threadId) });
      case 'item/started':
        return this.onItem(p.item, p, parent, false);
      case 'item/completed':
        return this.onItem(p.item, p, parent, true);
      case 'item/agentMessage/delta':
        return this.write(p, 'text', p.delta, parent);
      case 'item/reasoning/summaryTextDelta':
        return this.write(p, 'thinking', p.delta, parent);
      case 'item/reasoning/summaryPartAdded':
        return p.summaryIndex > 0 && this.write(p, 'thinking', '\n\n', parent);
      case 'item/commandExecution/outputDelta':
        return t.delta(this.itemId(p), 'output', p.delta);
      case 'turn/plan/updated':
        return main && t.todos(p.plan.map((s) => ({ text: s.step, status: TODO[s.status] ?? 'open' })));
      case 'thread/goal/updated':
        return void (main && (this.goal = p.goal?.status));
      case 'thread/goal/cleared':
        return void (main && (this.goal = null));
      case 'skills/changed':
        return void (this.rpc && !this.ctx.mcp && (this.looked = this.lookForSkills(this.rpc)));
      case 'thread/tokenUsage/updated':
        return this.onUsage(p, main);
      case 'account/rateLimits/updated': {
        const limits = windows(p.rateLimits);
        if (limits.length) t.emit('limits', { agent: 'codex', limits, plan: p.rateLimits.planType ?? undefined });
        return;
      }
      case 'model/rerouted':
        return main && t.notice(`Codex went on with ${p.toModel}.`);
      case 'error':
        return main && p.willRetry && t.item({ id: `${t.turn?.id}-retry`, type: 'notice', level: 'warn', text: `Codex does not get through (${p.error.message}). Trying again.` });
      case 'warning':
      case 'guardianWarning':
        return main && p.message && t.notice(p.message, { level: 'warn' });
      default:
    }
  }

  write(p, type, delta, parent) {
    const id = this.itemId(p);
    if (!this.thread.items.has(id)) this.thread.item({ id, type, text: '', streaming: true, ...(parent ? { parent } : {}) });
    this.thread.delta(id, 'text', delta);
  }

  onItem(item, p, parent, done) {
    const t = this.thread;
    const id = this.itemId(p, item.id);
    const status = done ? (STATUS[item.status] ?? 'done') : 'running';
    const step = (more) => t.item({ id, type: 'tool', status, parent, ...(item.durationMs ? { ms: item.durationMs } : {}), ...more });
    switch (item.type) {
      case 'agentMessage':
        if (!done) return;
        if (parent) (this.said ??= new Map()).set(p.threadId, item.text);
        return item.text.trim() ? t.item({ id, type: 'text', text: item.text, streaming: undefined, parent }) : t.items.has(id) && t.item({ id, streaming: undefined, hidden: true });
      case 'reasoning': {
        const thought = item.summary.join('\n\n').trim();
        if (done && (thought || t.items.has(id))) t.item({ id, type: 'thinking', text: thought, streaming: undefined, parent, ...(thought ? {} : { hidden: true }) });
        return;
      }
      case 'plan':
        return done && !parent && item.text.trim() && t.proposePlan(item.text.trim());
      case 'commandExecution':
        return step(commandStep(item));
      case 'fileChange':
        this.files.set(id, item.changes);
        return item.changes.forEach((c, i) => {
          const patch = patchFrom(c);
          t.item({ id: i ? `${id}.${i}` : id, type: 'tool', status, parent, kind: 'edit', title: c.path, path: c.path, patch, ...count(patch) });
        });
      case 'mcpToolCall':
        return step({ kind: 'mcp', title: `${item.server}: ${item.tool}`, detail: json(item.arguments), output: item.error?.message ?? (item.result?.content ?? []).map((c) => c.text ?? '').filter(Boolean).join('\n') });
      case 'dynamicToolCall':
        return step({ kind: 'tool', title: item.tool, detail: json(item.arguments) });
      case 'webSearch':
        return step({ kind: 'web', title: item.query || item.action?.url || item.action?.query || 'Search the web' });
      case 'imageView':
        return step({ kind: 'read', title: item.path, path: item.path });
      case 'contextCompaction':
        return done && !parent && t.item({ id, type: 'compaction', auto: !this.compacting }) && (this.compacting = false);
      case 'collabAgentToolCall':
        return this.onCollab(item, parent);
      case 'subAgentActivity':
        if (item.kind === 'started') return this.onChild(item.agentThreadId, { title: item.agentPath?.split('/').at(-1), model: item.model ?? undefined, parent });
        return item.kind !== 'interacted' && this.sub(item.agentThreadId, { status: STATUS[item.kind] ?? 'done' });
      default:
    }
  }

  onCollab(item, parent) {
    if (item.tool === 'spawnAgent') for (const id of item.receiverThreadIds) this.onChild(id, { title: firstLine(item.prompt, 70) || undefined, prompt: clip(item.prompt, 20000), model: item.model ?? undefined, parent });
    for (const [id, s] of Object.entries(item.agentsStates ?? {})) {
      const status = { completed: 'done', errored: 'error', interrupted: 'stopped', shutdown: 'done', running: 'running' }[s.status];
      if (status && this.subs.has(id)) this.sub(id, { status, ...(s.message ? { result: clip(s.message, 20000) } : {}) });
    }
  }

  onChild(threadId, { title, ...more }) {
    if (threadId === this.id) return;
    const known = this.subs.has(threadId);
    if (!known) this.subs.set(threadId, `sub.${threadId}`);
    const old = this.thread.items.get(`sub.${threadId}`);
    this.sub(threadId, { ...more, title: old?.title && old.title !== 'Subagent' ? old.title : (title ?? 'Subagent'), ...(old ? {} : { status: 'running', kind: more.kind ?? 'agent' }) });
  }

  sub(threadId, patch) {
    const id = this.subs.get(threadId);
    if (!id) return;
    const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined && v !== ''));
    if (clean.status) this.live[clean.status === 'running' ? 'add' : 'delete'](threadId);
    this.thread.item({ id, type: 'subagent', ...clean });
  }

  onUsage({ threadId, tokenUsage: u }, main) {
    // `total` of a resumed thread holds what was used before.
    const old = (this.totals ??= new Map()).get(threadId);
    const now = u.total;
    const more = (k) => Math.max(0, old ? (now[k] ?? 0) - (old[k] ?? 0) : (u.last[k] ?? 0));
    this.totals.set(threadId, now);
    const cached = more('cachedInputTokens');
    const rec = { model: this.model, input: Math.max(0, more('inputTokens') - cached), output: more('outputTokens'), cacheRead: cached, cacheWrite: more('cacheWriteInputTokens') };
    if (rec.input || rec.output || cached) this.thread.used(rec);
    if (main) this.thread.context(u.last.totalTokens, u.modelContextWindow);
    else this.sub(threadId, { tokens: now.totalTokens });
  }

  onEnd(turn) {
    const t = this.thread;
    if (turn.status === 'completed') return t.turnEnded({ state: 'done' });
    if (turn.status === 'interrupted') return t.turnEnded({ state: 'interrupted' });
    const { message = 'Codex stopped with an error', codexErrorInfo: info } = turn.error ?? {};
    const limit = LIMIT.includes(info);
    t.turnEnded({ state: 'error', error: friendly(message), code: limit ? 'limit' : info === 'unauthorized' ? 'login' : null, until: limit ? this.resetAt : null });
    if (limit) this.rpc?.call('account/rateLimits/read', undefined, 10_000).then((r) => {
      const until = Math.max(0, ...windows(r.rateLimits).filter((w) => w.used >= 100).map((w) => w.resetsAt));
      if (until > Date.now() && t.meta.limitedUntil) (t.meta.limitedUntil = until), t.wakeAtLimit(), t.changed();
    }, () => {});
  }
}

const patchFrom = (c) => (c.kind?.type === 'add' && !/^@@/m.test(c.diff) ? patchOf('', c.diff) : c.kind?.type === 'delete' && !/^@@/m.test(c.diff) ? patchOf(c.diff, '') : bare(c.diff));

/** `/bin/bash -lc '…'` around what it runs says nothing. */
export function unwrap(command) {
  const m = /^(?:\S*\/)?(?:ba|z|)sh -l?c (?:'([\s\S]*)'|"([\s\S]*)"|([\s\S]*))$/.exec(command ?? '');
  if (!m) return command ?? '';
  return m[1] !== undefined ? m[1].replaceAll(`'"'"'`, "'").replaceAll(`'\\''`, "'") : (m[2]?.replace(/\\(["\\$`])/g, '$1') ?? m[3]);
}

function commandStep(item) {
  const detail = unwrap(item.command);
  const output = item.aggregatedOutput ?? undefined;
  const acts = item.commandActions ?? [];
  const all = (type) => acts.length && acts.every((a) => a.type === type);
  if (all('read')) return { kind: 'read', title: acts.map((a) => a.name || a.path).join(', '), path: acts.length === 1 ? acts[0].path : undefined, detail };
  if (all('search') || all('listFiles')) return { kind: 'search', title: acts.map((a) => [a.query, a.path].filter(Boolean).join('  in  ') || a.command).join(', '), detail, output };
  return { kind: 'command', title: detail, detail, output };
}

/** Its limits. Paid plans have 5 hours and a week where it does not say, the others a month. */
export function windows(r) {
  // A model with an allowance of its own is told apart by its id.
  if (r?.limitId && r.limitId !== 'codex') return [];
  const first = ['free', 'go'].includes(r?.planType) ? 43200 : 300;
  const list = [[r?.primary, first], [r?.secondary, 10080]].filter(([w]) => Number.isFinite(w?.usedPercent)).map(([w, min]) => ({ id: `${w.windowDurationMins || min}m`, used: w.usedPercent, resetsAt: (w.resetsAt ?? 0) * 1000 }));
  const own = r?.individualLimit;
  if (own && own.limit !== 'unlimited' && Number.isFinite(own.remainingPercent)) list.push({ id: 'monthly_credits', used: 100 - own.remainingPercent, resetsAt: (own.resetsAt ?? 0) * 1000 });
  return list;
}
const loginCode = (s) => (/401|unauthorized|not logged in|login|sign in/i.test(s) ? 'login' : null);
const friendly = (s) => (loginCode(s) ? `Codex is not signed in on this server. ${s}` : s).slice(0, 2000);

/** Ask a Codex process something without a thread. */
async function control(fn) {
  const rpc = new Rpc(startAgent('codex', ['app-server'], { cwd: os.tmpdir() }), {});
  try {
    await rpc.call('initialize', CLIENT, 20_000);
    rpc.notify('initialized');
    return await fn(rpc);
  } finally {
    rpc.close();
  }
}

/** OpenAI wants every field named as required; one that may be missing is then null. */
export function strict(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = { ...schema };
  if (out.properties) {
    const must = new Set(schema.required ?? []);
    out.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => {
      const s = strict(v);
      return [k, must.has(k) ? s : { anyOf: [s, { type: 'null' }] }];
    }));
    Object.assign(out, { required: Object.keys(schema.properties), additionalProperties: false });
  }
  if (out.items) out.items = strict(out.items);
  for (const k of ['maxLength', 'minLength', 'maxItems', 'minItems', 'default', 'pattern']) delete out[k];
  return out;
}
const withoutNulls = (v) => (Array.isArray(v) ? v.map(withoutNulls) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, withoutNulls(x)])) : v);

// --- conversations from outside of Vicar -------------------------------------------------

const pastOf = (t) => ({ session: t.id, cwd: t.cwd, title: t.name || firstLine(t.preview, 80), branch: t.gitInfo?.branch ?? null, at: (t.recencyAt ?? t.updatedAt) * 1000 });

/** The turns of a saved thread as items (past.js). */
export function replay({ id, turns }) {
  const rec = new Recording();
  const driver = new CodexDriver(rec, {});
  driver.id = id;
  for (const turn of turns) {
    for (const item of turn.items) {
      if (item.type !== 'userMessage') {
        driver.onItem(item, { threadId: id }, undefined, true);
        continue;
      }
      const words = item.content.map((c) => (c.type === 'text' ? c.text : /image/i.test(c.type) ? '[image]' : '')).filter(Boolean).join('\n').trim();
      if (words) rec.begin(words, (turn.startedAt ?? 0) * 1000 || rec.now);
    }
    if (turn.completedAt) rec.now = turn.completedAt * 1000;
    rec.end({ interrupted: 'interrupted', failed: 'error' }[turn.status] ?? 'done');
  }
  return rec.list();
}

export const codex = {
  id: 'codex',
  label: 'Codex',
  bin: 'codex',
  steer: true,
  plan: true,
  Driver: CodexDriver,
  modes: () => ['ask', 'edits', 'auto', 'full'],
  login: 'codex login --device-auth',

  past: {
    list: async () => (await control((rpc) => rpc.call('thread/list', { limit: 200, sortKey: 'updated_at', archived: false }, 30_000))).data.map(pastOf),
    async read(threadId) {
      const { thread } = await control((rpc) => rpc.call('thread/read', { threadId, includeTurns: true }, 60_000));
      return { ...pastOf(thread), items: replay(thread) };
    },
  },

  async commands(cwd) {
    return commandsFrom(skillsFrom(await control((rpc) => rpc.call('skills/list', { cwds: [cwd] }, 20_000))));
  },

  async signedIn() {
    const r = await run('codex', ['login', 'status'], { timeoutMs: 15000 });
    return r.code === 0 ? true : /not logged in/i.test(r.stdout + r.stderr) ? false : null;
  },

  async models() {
    const { data = [] } = await control((rpc) => rpc.call('model/list', {}, 20_000));
    // The default comes first and stays the default when Codex changes it.
    return data.filter((m) => !m.hidden).sort((a, b) => b.isDefault - a.isDefault).map((m) => ({ id: m.isDefault ? '' : m.model, label: m.displayName, note: m.description, efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort) }));
  },

  async limits() {
    const [r, who] = await control((rpc) => Promise.all([rpc.call('account/rateLimits/read', undefined, 20_000), rpc.call('account/read', {}, 20_000).catch(() => null)]));
    const email = who?.account?.email;
    return { plan: r.rateLimits.planType ?? null, account: email ? { email, org: who.account.workspaceName ?? null } : null, credits: r.rateLimitResetCredits?.availableCount ?? 0, limits: windows(r.rateLimitsByLimitId?.codex ?? r.rateLimits) };
  },

  /** One answer as JSON, in the shape `claude -p` gives. It can read this machine, but change nothing. */
  async think({ system, input, schema, effort, timeoutMs = 60_000 }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vicar-think-'));
    try {
      const [schemaFile, answer] = ['schema.json', 'answer.json'].map((f) => path.join(dir, f));
      fs.writeFileSync(schemaFile, JSON.stringify(strict(schema)));
      const r = await run('codex', ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--output-schema', schemaFile, '--output-last-message', answer, ...(effort ? ['-c', `model_reasoning_effort="${effort === 'max' ? 'xhigh' : effort}"`] : []), '-'], { cwd: dir, input: `${system}\n\nAnswer from this input alone, without tools:\n\n${input}`, timeoutMs });
      if (r.code !== 0) return r;
      return { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', structured_output: withoutNulls(JSON.parse(fs.readFileSync(answer, 'utf8'))) }), stderr: '' };
    } catch (err) {
      return { code: 1, stdout: '', stderr: err.message };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
};

