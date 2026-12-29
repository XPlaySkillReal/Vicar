// One server with Vicar's app (host/) on it: keeps the connection, the threads
// as the host reports them, and what is known of its agents.
//
// Events: 'status'            the connection
//         'change'            the threads
//         'thread-status'     { thread, from, to }: working, blocked, done, idle
//         'ask'               { thread, item }: an agent needs you
//         'ended'             { thread, state, reply, error, code }
//         'items' 'tool'      passed on as they come
//         'limits'            usage limits of its accounts

import { EventEmitter } from 'node:events';
import { HostClient, HostError } from './host-client.js';
import { installHost } from './install.js';
import { createTransport } from './transports.js';
import { logger } from '../log.js';
import { tr } from '../../web/js/i18n.js';

const log = logger('machine');
const RETRY_MS = [1000, 2000, 5000, 10000, 30000, 60000];
const PING_MS = 30000;

/** A thread's state in the words the rest of Vicar uses. */
export const statusOf = (t) => (t.status === 'waiting' ? 'blocked' : t.status === 'working' ? 'working' : t.unread ? 'done' : 'idle');

/** Methods that answer with the thread as it is now. */
const GIVES_THREAD = new Set(['thread.create', 'thread.adopt', 'thread.get', 'thread.update', 'thread.implement']);

/** Methods after which its agent works in the thread's folder. */
const STARTS_WORK = new Set(['thread.send', 'thread.sendQueued', 'thread.implement', 'thread.compact']);

/**
 * Whether a thread in an answer is newer than what events said of it meanwhile.
 * In doubt the event counts: the host sends another one after every change.
 */
const isNewer = (t, news) => !news.has(t.id) || news.get(t.id)?.updated < t.updated;

export class Machine extends EventEmitter {
  constructor(def, { resolveKey, transport, heard = new Map() } = {}) {
    super();
    this.def = def;
    this.id = def.id;
    this.label = def.label;
    this.kind = def.kind;
    this.makeTransport = transport ?? (() => createTransport(def, { resolveKey }));
    this.all = new Map(); // thread id -> summary; kept while the connection is away
    this.heard = heard;
    this.missed = new Map(); // thread id -> summary: ended while nobody was connected, not told yet
    this.status = 'idle';
    this.error = null;
    this.errorCode = null;
    this.info = {};
    this.limits = [];
    this.toolkits = new Map(); // name -> tools
    this.watching = new Map(); // thread id -> how many watch it
    this.calls = new Set(); // per open call: what events said of threads meanwhile, id -> summary, null: gone
  }

  /** Its own threads, without those that work on another machine (remotes.js). */
  get threads() {
    return new Map([...this.all].filter(([, t]) => !t.via));
  }

  get home() {
    return this.info.home ?? null;
  }

  /** Whether Vicar's app over there knows this already; an older one does not. */
  can(feature) {
    return Boolean(this.info.features?.includes(feature));
  }

  setStatus(status, error = null, code = null) {
    const changed = this.status !== status || this.error !== error;
    Object.assign(this, { status, error, errorCode: code });
    if (changed) this.emit('status', this.publicState());
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.loop();
  }

  stop() {
    this.running = false;
    this.wake?.();
    this.teardown();
    this.setStatus('idle');
  }

  /** Try again now. */
  kick() {
    if (this.status === 'online') return;
    this.tries = 0;
    this.wake?.();
  }

  teardown() {
    clearInterval(this.pinger);
    this.client?.close();
    this.client = null;
    this.transport?.close();
    this.transport = null;
  }

  async loop() {
    this.tries = 0;
    while (this.running) {
      this.setStatus('connecting', this.error, this.errorCode);
      try {
        await this.connect();
        this.tries = 0;
        await new Promise((r) => (this.client.closed ? r() : this.client.once('close', r)));
        if (this.running) this.setStatus('offline', tr('The connection was lost.'));
      } catch (err) {
        if (!this.running) break;
        log.debug(`${this.label}: ${err.message}`);
        if (err.fingerprint) this.seenHostKey = err.fingerprint;
        this.setStatus(err.code === 'NO_HOST' ? 'missing' : 'error', err.message, err.code ?? null);
      }
      if (!this.running) break;
      this.teardown();
      const ms = RETRY_MS[Math.min(this.tries++, RETRY_MS.length - 1)];
      await new Promise((r) => {
        const timer = setTimeout(r, ms);
        timer.unref?.();
        this.wake = () => (clearTimeout(timer), r());
      });
    }
    this.teardown();
  }

  async connect() {
    const transport = (this.transport = this.makeTransport());
    transport.on?.('close', () => this.client?.close());
    await transport.connect();
    this.seenHostKey = transport.seenHostKey ?? null;
    const client = new HostClient(await transport.open());
    if (!this.running || this.transport !== transport) return client.close();
    this.client = client;
    client.on('thread', (t) => {
      for (const news of this.calls) news.set(t.id, t);
      this.onThread(t);
    });
    client.on('gone', ({ thread }) => {
      for (const news of this.calls) news.set(thread, null);
      const t = this.all.get(thread);
      this.all.delete(thread);
      if (t) this.emit('gone', { thread: t });
      this.emit('change');
    });
    client.on('ask', ({ thread, item }) => this.emit('ask', { thread: this.all.get(thread) ?? { id: thread }, item }));
    let greeted = false;
    // One that comes before the threads are known is found among them below.
    client.on('ended', (e) => (greeted || this.heard.get(this.id) === undefined) && this.emit('ended', { ...e, thread: this.all.get(e.thread) ?? { id: e.thread } }));
    client.on('items', (d) => this.emit('items', d));
    client.on('tool', (c) => this.emit('tool', c));
    client.on('limits', (l) => this.setLimits(l));
    client.on('agents', () => {
      this.agentList = null;
      this.emit('change');
    });
    await client.call('subscribe');
    const { res, news } = await this.ask(client, 'hello');
    const { limits, ...info } = res;
    const threads = res.threads.filter((t) => isNewer(t, news));
    delete info.threads;
    this.info = info;
    this.findMissed(threads);
    greeted = true;
    const now = new Map(threads.map((t) => [t.id, t]));
    for (const id of this.all.keys()) if (!now.has(id) && !news.get(id)) this.all.delete(id);
    for (const t of threads) this.onThread(t, { quiet: !this.greeted });
    this.greeted = true;
    this.setLimits(limits);
    for (const [name, tools] of this.toolkits) await client.call('tools.offer', { name, tools });
    for (const id of this.watching.keys()) await client.call('thread.watch', { thread: id, limit: 1 }).catch(() => {});
    this.pinger = setInterval(() => client.call('thread.unwatch', { thread: '' }, { timeoutMs: 20000 }).catch((err) => err.code === 'timeout' && client.close()), PING_MS);
    this.pinger.unref?.();
    this.setStatus('online');
    this.emit('change');
  }

  /** Threads whose turn ended since Vicar last heard of one here. The very first time there is nothing to compare with. */
  findMissed(threads) {
    const heard = this.heard.get(this.id);
    for (const t of heard === undefined ? [] : threads) {
      if ((t.doneAt ?? 0) > heard && t.status === 'idle' && !t.role && !t.agents?.length && t.lastState !== 'interrupted') this.missed.set(t.id, t);
    }
    const last = Math.max(0, ...threads.map((t) => t.doneAt ?? 0));
    if (heard === undefined || last > heard) this.heard.set(this.id, last);
  }

  takeMissed() {
    const out = [...this.missed.values()];
    this.missed.clear();
    return out;
  }

  onThread(t, { quiet = false } = {}) {
    const old = this.all.get(t.id);
    this.all.set(t.id, t);
    if ((t.doneAt ?? 0) > (this.heard.get(this.id) ?? Infinity)) this.heard.set(this.id, t.doneAt);
    const [from, to] = [old && statusOf(old), statusOf(t)];
    if (from !== to && old && !quiet) this.emit('thread-status', { thread: t, from, to });
    this.emit('change');
  }

  setLimits(limits) {
    this.limits = limits ?? [];
    this.emit('limits');
  }

  /** An answer, and what events said of threads while it was on its way: it may be older than they are. */
  async ask(client, method, params, opts) {
    const news = new Map();
    this.calls.add(news);
    try {
      return { res: await client.call(method, params, opts), news };
    } finally {
      this.calls.delete(news);
    }
  }

  async call(method, params, opts) {
    if (!this.client || this.client.closed) throw new HostError('offline', tr('{machine} is not connected.', { machine: this.label }));
    if (STARTS_WORK.has(method) && this.all.has(params?.thread)) await this.beforeWork?.(this.all.get(params.thread));
    const { res, news } = await this.ask(this.client, method, params, opts);
    // Known here at once, not only with its next event: whoever asked may go on with it right away.
    if (GIVES_THREAD.has(method) && res?.id && res.agent && isNewer(res, news)) this.onThread(res);
    return res;
  }

  /** The agents over there: installed, signed in, their models. */
  async agents({ refresh = false } = {}) {
    if (refresh || !this.agentList || Date.now() - this.agentsAt > 60_000) {
      this.agentsAt = Date.now();
      this.agentList = this.call('agents.list', { refresh }, { timeoutMs: 60_000 });
      this.agentList.catch(() => (this.agentList = null));
    }
    return this.agentList;
  }

  /** Tools for the agents of threads with this toolkit; offered again after every reconnect. */
  offerTools(name, tools) {
    this.toolkits.set(name, tools);
    if (this.status === 'online') this.call('tools.offer', { name, tools }).catch((err) => log.warn(err.message));
  }

  /** Get the items of a thread as they come ('items'), until unwatched as often. */
  async watch(id, params = {}) {
    const res = await this.call('thread.watch', { thread: id, ...params });
    this.watching.set(id, (this.watching.get(id) ?? 0) + 1);
    return res;
  }

  unwatch(id) {
    const n = (this.watching.get(id) ?? 0) - 1;
    if (n > 0) return void this.watching.set(id, n);
    if (this.watching.delete(id)) this.call('thread.unwatch', { thread: id }).catch(() => {});
  }

  /** Run a sh script on that machine; resolves what it printed, rejects with `exitCode`. */
  async exec(script, { input, timeoutMs = 15000 } = {}) {
    if (!this.transport?.exec) throw new HostError('offline', tr('{machine} is not connected.', { machine: this.label }));
    return this.transport.exec(script, timeoutMs, input);
  }

  /** Put Vicar's app on that server, or the current version of it. */
  async install(onStep = () => {}) {
    const transport = this.makeTransport();
    try {
      await transport.connect();
      await installHost(transport, onStep);
    } finally {
      transport.close();
    }
    this.client?.close(); // the old one ended
    this.kick();
  }

  publicState() {
    return {
      id: this.id,
      label: this.label,
      kind: this.kind,
      status: this.status,
      error: this.error,
      errorCode: this.errorCode,
      version: this.info.version ?? null,
      home: this.home,
      seenHostKey: this.seenHostKey ?? null,
    };
  }
}
