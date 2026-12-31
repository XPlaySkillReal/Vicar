// The host: all threads of this machine, and what Vicar can ask of them over
// the socket (server.js). It knows nothing of browsers, voice or other machines.

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agents } from './agents/index.js';
import { withOwn } from './commands.js';
import { diff } from './git.js';
import { Store } from './store.js';
import { PLAN_PREFIX, Thread } from './thread.js';
import { UsageLog } from './usage.js';
import { VERSION, expandHome, log, newId } from './util.js';

const IDLE_MS = 10 * 60_000; // then an idle agent's process ends; its session is resumed with the next message
const TOOL_MS = 15 * 60_000;

export class Host extends EventEmitter {
  constructor({ store = new Store(), agents = new Agents(), usage = new UsageLog(), mcp = null } = {}) {
    super();
    this.setMaxListeners(0);
    this.store = store;
    this.agents = agents;
    this.usage = usage;
    this.agents.used = (r) => this.usage.add(r); // calls outside of any thread
    this.mcp = mcp; // (thread) => MCP server definition for its agent, see mcp.js
    this.threads = new Map();
    this.toolCalls = new Map(); // id -> { resolve, thread }
    this.toolkits = new Map(); // name -> { tools, call(…) } registered by Vicar
    for (const meta of store.list()) this.adopt(new Thread(this.threadOptions(meta)));
    this.idleTimer = setInterval(() => this.closeIdle(), 60_000);
    this.idleTimer.unref();
  }

  /** Go on with what a restart cut off. Apart from the constructor, so nothing starts in tests. */
  begin() {
    for (const t of this.threads.values()) t.resume();
    this.agents.list().then(() => this.emit('event', 'agents', null), () => {});
  }

  threadOptions(meta) {
    return {
      meta,
      store: this.store,
      usage: (r) => this.usage.add(r),
      driver: (thread) => {
        const def = this.agents.get(thread.meta.agent);
        return new def.Driver(thread, {
          mcp: thread.meta.toolkit && this.mcp ? this.mcp(thread) : null,
          via: thread.meta.via ?? null,
          canAuto: (model) => this.agents.model(def.id, model)?.auto !== false,
          def,
        });
      },
      offers: (thread) => this.offers(thread.meta),
      models: async ({ meta: { agent } }) => (await this.agents.list()).find((a) => a.id === agent)?.models ?? [],
    };
  }

  /** The "/" commands of an agent in a folder. One that works on another machine sees none of that folder's own. */
  async offers({ agent, cwd, via }) {
    const dir = via ? os.homedir() : path.resolve(expandHome(String(cwd ?? '')) || os.homedir());
    return (await this.agents.commands?.(agent, dir)) ?? [];
  }

  adopt(t) {
    this.threads.set(t.id, t);
    const tell = () => {
      clearTimeout(t.summaryTimer);
      t.summaryTimer = null;
      if (this.threads.get(t.id) === t) this.emit('event', 'thread', t.summary());
    };
    t.tellNow = () => t.summaryTimer && tell();
    const later = () => {
      t.summaryTimer ??= setTimeout(tell, 30);
    };
    // Whoever hears of a question, a plan or an end looks at the thread: it is up to date by then.
    const now = (event, data) => {
      t.tellNow();
      this.emit('event', event, data);
    };
    t.on('summary', later);
    t.on('items', (items) => this.emit('items', t.id, { thread: t.id, items }));
    t.on('delta', (d) => this.emit('items', t.id, { thread: t.id, delta: d }));
    t.on('ask', (item) => now('ask', { thread: t.id, item }));
    t.on('ended', (e) => now('ended', { thread: t.id, ...e, reply: lastReply(t) }));
    t.on('untitled', (text) => this.agents.title?.(text, t.meta.cwd).then((title) => title && t.titled(title), (err) => log.debug(`title: ${err.message}`)));
    t.on('commands', (list) => !t.meta.via && this.agents.offered?.(t.meta.agent, t.meta.cwd, list));
    t.on('limits', (l) => {
      l.agent = t.meta.agent;
      if (this.agents.heard(l)) this.emit('event', 'limits', this.agents.knownLimits());
    });
    return t;
  }

  get(id) {
    const t = this.threads.get(id);
    if (!t) throw Object.assign(new Error('This thread is gone'), { code: 'not_found' });
    return t;
  }

  closeIdle(now = Date.now()) {
    for (const t of this.threads.values()) {
      if (t.turn || t.asks.size || now - (t.meta.updated ?? 0) < IDLE_MS || t.driver?.busy) continue;
      if (t.driver) t.closeDriver();
      if (!t.watchers) t.unload();
    }
  }

  close() {
    clearInterval(this.idleTimer);
    for (const t of this.threads.values()) {
      clearTimeout(t.summaryTimer);
      // A running turn stays marked as open, so the next start goes on with it.
      const { tasks = [] } = t.meta;
      const open = Boolean(t.turn || tasks.length);
      t.turn = null;
      t.meta.tasks = []; // kept below, not over
      t.stop();
      if (open) this.store.saveMeta({ ...t.meta, tasks, turnOpen: true });
    }
  }

  // --- tools Vicar gives to an agent (the orchestrator) -----------------------------

  callTool(thread, name, args) {
    const kit = this.toolkits.get(thread.meta.toolkit);
    if (!kit) return Promise.resolve({ ok: false, text: 'Vicar is not connected to this server right now. Try again in a moment.' });
    const id = newId('call_');
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.toolResult({ id, ok: false, text: 'Vicar did not answer in time.' }), TOOL_MS);
      this.toolCalls.set(id, { timer, resolve, kit });
      kit.call({ id, thread: thread.id, turn: thread.turn?.id ?? null, name, args });
    });
  }

  toolResult({ id, ok, text }) {
    const c = this.toolCalls.get(id);
    if (!c) return;
    this.toolCalls.delete(id);
    clearTimeout(c.timer);
    c.resolve({ ok: Boolean(ok), text: String(text ?? '') });
  }

  /** The connection that offered these tools is gone. */
  dropToolkit(name, kit) {
    if (this.toolkits.get(name) === kit) this.toolkits.delete(name);
    for (const [id, c] of this.toolCalls) if (c.kit === kit) this.toolResult({ id, ok: false, text: 'Vicar was disconnected before it answered.' });
  }

  // --- requests ------------------------------------------------------------------------

  /** Every method Vicar can call. `client` is its connection (server.js). */
  methods = {
    hello: async () => ({ version: VERSION, features: ['run', 'commands'], hostname: os.hostname(), home: os.homedir(), user: os.userInfo().username, platform: process.platform, pid: process.pid, threads: [...this.threads.values()].map((t) => t.summary()), limits: this.agents.knownLimits() }),
    'agents.list': ({ refresh }) => this.agents.list({ refresh }),
    'agents.limits': ({ refresh }) => this.agents.limits({ refresh }),
    'usage.stats': (p) => this.usage.stats(p),
    /** One answer from a model, as JSON, without a thread: titles, the Souffleur, the memory review. */
    think: (p) => this.agents.think(p),
    /** What "/" offers: in a thread, or before there is one for an agent and a folder. */
    'commands.list': async ({ thread, agent, cwd, via }) => {
      if (thread) return this.get(thread).listCommands();
      return withOwn(await this.offers({ agent: this.agents.get(agent).id, cwd, via }), { live: false });
    },
    'folders.list': ({ dir = '~' }) => listFolders(path.resolve('/', expandHome(dir))),

    'thread.create': async (p) => {
      const def = this.agents.get(p.agent);
      const cwd = p.via ? p.cwd : path.resolve(expandHome(String(p.cwd ?? '')) || '/');
      if (!p.via && !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`There is no folder ${cwd}`);
      const mode = fitting(def, p.mode ?? 'auto');
      const now = Date.now();
      const keep = ['title', 'model', 'effort', 'mode', 'plan', 'fast', 'parent', 'origin', 'toolkit', 'system', 'allowed', 'disallowed', 'autoContinue', 'role', 'copy', 'via', 'systemKey', 'setup'];
      const meta = { id: newId('t_'), agent: def.id, cwd, created: now, updated: now, ...Object.fromEntries(keep.filter((k) => p[k] !== undefined).map((k) => [k, p[k]])), mode };
      if (meta.title) meta.titleBy = 'user';
      const t = this.adopt(new Thread(this.threadOptions(meta)));
      t.changed();
      if (p.text?.trim()) await t.send({ text: p.text, files: p.files, source: p.source, show: p.show, taskId: p.taskId });
      return t.summary();
    },
    /** What you talked about with an agent outside of Vicar, as far as it is not here yet and its folder still is. */
    'past.list': async () => {
      const here = new Set([...this.threads.values()].map((t) => t.meta.session));
      return (await this.agents.past()).filter((s) => s.cwd && !here.has(s.session) && !/\/\.cache\/vicar\//.test(`${s.cwd}/`) && fs.existsSync(s.cwd));
    },
    /** Go on with one of them here, as a thread. */
    'thread.adopt': async ({ agent, session, mode, autoContinue }) => {
      const def = this.agents.get(agent);
      if (typeof session !== 'string' || !def.past) throw new Error('That conversation is gone');
      const { cwd, title, at, branch, items } = await def.past.read(session);
      if (!fs.existsSync(cwd)) throw new Error(`There is no folder ${cwd}`);
      const known = [...this.threads.values()].find((t) => t.meta.session === session);
      if (known) return known.summary();
      const meta = { id: newId('t_'), agent: def.id, cwd, session, branch, mode: fitting(def, mode ?? 'auto'), ...(autoContinue === undefined ? {} : { autoContinue }), origin: 'past', title: String(title || cwd).replace(/\s+/g, ' ').trim().slice(0, 80), titleBy: 'user', created: items[0]?.at ?? at, updated: at, lastTurnAt: at, doneAt: at, seenAt: at };
      const t = this.adopt(new Thread(this.threadOptions(meta)));
      this.store.saveMeta(t.meta);
      if (items.length) this.store.append(t.id, items);
      t.emit('summary');
      return t.summary();
    },
    'thread.get': ({ thread }) => this.get(thread).summary(),
    'thread.read': ({ thread, ...p }) => this.get(thread).read(p),
    'thread.item': ({ thread, item }) => this.get(thread).items.get(item) ?? null,
    'thread.send': ({ thread, steer, ...msg }) => this.get(thread).send(msg, { steer }),
    'thread.interrupt': ({ thread }) => this.get(thread).interrupt(),
    'thread.answer': ({ thread, ask, reply }) => this.get(thread).answer(ask, reply),
    'thread.update': ({ thread, ...patch }) => {
      const t = this.get(thread);
      if (patch.mode) patch.mode = fitting(this.agents.get(t.meta.agent), patch.mode);
      t.update(patch);
      return t.summary();
    },
    'thread.seen': ({ thread }) => this.get(thread).seen(),
    'thread.unqueue': ({ thread, id }) => this.get(thread).unqueue(id),
    'thread.sendQueued': ({ thread, id }) => this.get(thread).sendQueued(id),
    'thread.stopAgent': ({ thread, item }) => {
      const { driver } = this.get(thread);
      if (!driver?.stopAgent) throw new Error('This subagent cannot be stopped on its own');
      return driver.stopAgent(item);
    },
    /** A command of the project, next to the agent: { name, command, dir, url }. Whether it may run is Vicar's business. */
    'thread.run': ({ thread, name, command, dir, url }) => {
      if (![name, command].every((x) => typeof x === 'string' && x.trim())) throw new Error('A command needs a name and what to run');
      return { id: this.get(thread).startRun({ name, command, dir, url }).id };
    },
    'thread.stopRun': ({ thread, item }) => this.get(thread).stopRun(item),
    'thread.compact': ({ thread }) => {
      const t = this.get(thread);
      return t.driver?.compact ? t.driver.compact() : t.send({ text: '/compact' });
    },
    'thread.diff': ({ thread, item, file }) => {
      const c = this.get(thread).items.get(item);
      if (c?.type !== 'changes') throw new Error('Those changes are gone');
      return diff(c.root, c.from, c.to, file);
    },
    /** Carry out a proposed plan: here, or in a new thread that starts with nothing else. */
    'thread.implement': async ({ thread, item, fresh, taskId }) => {
      const t = this.get(thread);
      if (!fresh) return t.implement(item, taskId);
      const plan = t.planText(item);
      const { agent, cwd, model, effort, mode, autoContinue, copy, via } = t.meta;
      const { text, title = `${t.meta.title ?? 'Plan'}`.slice(0, 70) } = plan;
      t.item({ id: item, state: 'implemented' });
      try {
        const made = await this.methods['thread.create']({ agent, cwd, model, effort, mode, autoContinue, copy, via, origin: 'plan', parent: t.id, title, text: PLAN_PREFIX + text, taskId });
        t.item({ id: item, in: made.id });
        t.changed();
        return made;
      } catch (err) {
        t.item({ id: item, state: 'open' });
        t.meta.proposed = { id: item, at: Date.now() };
        t.changed();
        throw err;
      }
    },
    'thread.delete': ({ thread }) => {
      const t = this.get(thread);
      t.turn = null;
      t.stop();
      this.threads.delete(thread);
      this.store.remove(thread);
      this.emit('event', 'gone', { thread });
      return true;
    },
    'tool.result': (p) => this.toolResult(p),
  };

  async call(method, params = {}, client = null) {
    if (!Object.hasOwn(this.methods, method)) throw Object.assign(new Error(`Unknown method ${method}`), { code: 'unknown_method' });
    log.debug(method, params.thread ?? '');
    const res = (await this.methods[method](params, client)) ?? null;
    // Whoever asked may look at the thread right away, e.g. wait for the turn this began.
    this.threads.get(params.thread)?.tellNow();
    return res;
  }
}

/** The mode asked for; an agent that has no "auto" asks you instead. */
function fitting(def, mode) {
  if (def.modes().includes(mode)) return mode;
  if (mode === 'auto') return 'ask';
  throw new Error(`${def.label} cannot run with this permission mode here`);
}

/** The agent's last message of the turn that just ended. */
export function lastReply(t) {
  const items = t.read({ limit: 60 }).items;
  const text = items.findLast((i) => i.type === 'text' && i.text?.trim() && !i.hidden);
  const user = items.findLastIndex((i) => i.type === 'user');
  return text && items.indexOf(text) > user ? text.text.slice(-6000) : '';
}

async function listFolders(dir) {
  const names = await fs.promises.readdir(dir, { withFileTypes: true }).catch((err) => {
    throw new Error(err.code === 'EACCES' ? `No access to ${dir}` : `There is no folder ${dir}`);
  });
  const folders = names.filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules').map((d) => d.name).sort((a, b) => a.localeCompare(b)).slice(0, 500);
  const repos = await Promise.all(folders.map((f) => fs.promises.access(path.join(dir, f, '.git')).then(() => true, () => false)));
  return { dir, parent: path.dirname(dir), folders: folders.map((name, i) => ({ name, repo: repos[i] })) };
}
