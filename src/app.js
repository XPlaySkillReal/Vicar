// Wires everything together and serves the web app + JSON API.

import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import { spawn } from 'node:child_process';
import ssh2 from 'ssh2';
import { DATA_DIR, Settings, WEB_DIR, ensureDir } from './config.js';
import { Vault } from './vault.js';
import { Auth, SESSION_COOKIE, httpError } from './auth.js';
import { Fleet, LOCAL_ID } from './herdr/fleet.js';
import { herdrRequest } from './herdr/rpc.js';
import { LocalTransport, OpenSshTransport, SshTransport } from './herdr/transports.js';
import { Tasks } from './orchestrator/tasks.js';
import { Orchestrator } from './orchestrator/orchestrator.js';
import { detectAgents } from './orchestrator/agents.js';
import { OPENAI_PRESETS } from './orchestrator/brains/openai.js';
import { ACP_PRESETS } from './orchestrator/brains/acp.js';
import { AGENT_KINDS } from './orchestrator/tools.js';
import { Memory } from './memory/memory.js';
import { Reflector } from './memory/reflect.js';
import { KrokoService, KROKO_MODELS } from './voice/kroko.js';
import { TtsService } from './voice/tts.js';
import { VoicePipeline } from './voice/pipeline.js';
import { Hub } from './hub.js';
import { Router, SECURITY_HEADERS, parseCookies, readJsonBody, sameOrigin, sendJson, serveStatic } from './http/http.js';
import { loadTls } from './tls.js';
import { randomToken } from './crypto.js';
import { logger } from './log.js';

const log = logger('vicar');
export const VERSION = '0.1.0';

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
const SECRET_NAMES = new Set(['anthropicApiKey', 'openaiApiKey', ...Object.keys(OPENAI_PRESETS).map((p) => `openaiApiKey:${p}`)]);

export async function createApp() {
  ensureDir(DATA_DIR);
  const settings = new Settings();
  const vault = new Vault();
  const auth = new Auth(vault);
  const fleet = new Fleet({ vault });
  const tasks = new Tasks();
  const memory = new Memory({ settings, fleet });
  const reflector = new Reflector({ memory, settings, vault, agent: () => orchestrator.sideAgent() });
  const orchestrator = new Orchestrator({ settings, vault, fleet, tasks, memory });
  const hub = new Hub({ fleet });
  const kroko = new KrokoService({ settings });
  const tts = new TtsService({ settings });
  const voice = new VoicePipeline({ settings, orchestrator, kroko, tts, hub });

  // --- live updates to browsers ---------------------------------------------

  fleet.on('change', () => {
    hub.broadcast({ type: 'fleet', tree: fleet.tree(), summary: fleet.summary() });
    memory.observeFleet(fleet.sessions());
  });
  for (const ev of ['transcript.add', 'transcript.delta', 'transcript.tool', 'transcript.done', 'confirm.request', 'confirm.done']) {
    orchestrator.on(ev, (data) => hub.broadcast({ type: ev, data }));
  }
  orchestrator.on('state', (state) => hub.broadcast({ type: 'orchestrator', state }));
  tasks.onChange(() => hub.broadcast({ type: 'tasks', tasks: tasks.recent() }));
  memory.on('learned', ({ item, actor, updated }) => {
    hub.broadcast({ type: 'learned', item: { id: item.id, kind: item.kind, text: item.text ?? item.title, status: item.status }, actor, updated: Boolean(updated) });
  });
  memory.on('change', () => hub.broadcast({ type: 'memory.changed' }));
  kroko.on('status', () => hub.broadcast({ type: 'voice', voice: voiceStatus() }));
  kroko.on('progress', (install) => hub.broadcast({ type: 'voice.install', install }));

  function notice(text, { speak = true, level = 'info' } = {}) {
    hub.broadcast({ type: 'notice', text, level });
    if (speak) voice.speak(text);
  }

  // Agent status transitions -> task ledger, notices, orchestrator summaries.
  const lastNotice = new Map();
  fleet.on('agent-status', ({ session, from, to }) => {
    const task = tasks.onAgentStatus(session.id, to);
    hub.broadcast({ type: 'agent-status', session, from, to, task });
    const key = `${session.id}:${to}`;
    if (Date.now() - (lastNotice.get(key) ?? 0) < 15000) return;
    lastNotice.set(key, Date.now());
    const n = settings.get().notifications;
    const label = `${session.agent ?? 'agent'}${session.name ? ` ${session.name}` : ''}`;
    const where = `${label} on ${session.machine} (session ${session.id}, workspace ${session.workspace})`;
    const summarize = n.summarize === 'all' || (n.summarize === 'tasks' && task);
    if (to === 'blocked' && n.announceBlocked) {
      if (summarize) orchestrator.notify(`[Vicar event] ${where} is blocked waiting for the user. Read it and say in one sentence what it asks.`);
      else notice(`${label} needs your input.`, { level: 'warn' });
    } else if (from === 'working' && (to === 'done' || (to === 'idle' && task)) && n.announceDone) {
      if (summarize) {
        const what = task ? ` the task "${task.text.slice(0, 200)}"` : ' its work';
        orchestrator.notify(`[Vicar event] ${where} finished${what}. Read the session and report the outcome in one or two sentences.`);
      } else {
        notice(`${label} on ${session.machine} is done.`, { speak: Boolean(task) || n.speakUntracked === true });
      }
    }
  });

  // --- WebSocket messages ----------------------------------------------------

  hub.on('open', (client) => client.send({ type: 'hello', version: VERSION }));
  hub.on('close', (client) => voice.dropClient(client));
  hub.on('audio', (client, data) => voice.feed(client, data));
  hub.on('message', (client, msg) => {
    switch (msg.type) {
      case 'say':
        voice.silence();
        orchestrator.say(String(msg.text ?? ''), { source: 'text' });
        break;
      case 'stt.start':
        voice.startListening(client);
        break;
      case 'stt.stop':
        voice.stopListening(client, { submit: true });
        break;
      case 'stt.cancel':
        voice.stopListening(client, { submit: false });
        break;
      case 'tts.stop':
        voice.silence();
        break;
      case 'confirm':
        orchestrator.resolveConfirm(msg.id, Boolean(msg.approve));
        break;
      case 'cancel':
        voice.silence();
        orchestrator.cancel();
        break;
      default:
        break;
    }
  });

  // --- helpers ----------------------------------------------------------------

  function voiceStatus() {
    return { stt: { ...kroko.status(), languages: Object.keys(KROKO_MODELS) }, tts: tts.status() };
  }

  function publicMachine(def) {
    const auth = def.auth ?? {};
    return {
      id: def.id,
      label: def.label,
      kind: def.kind,
      enabled: def.enabled !== false,
      host: def.host ?? '',
      port: def.port ?? 22,
      username: def.username ?? '',
      target: def.target ?? '',
      session: def.session ?? '',
      socketPath: def.socketPath ?? '',
      hostKey: def.hostKey ?? null,
      auth: {
        type: auth.type ?? 'agent',
        hasPrivateKey: Boolean(auth.privateKey),
        hasPassphrase: Boolean(auth.passphrase),
        hasPassword: Boolean(auth.password),
      },
    };
  }

  function machineFromBody(body, existing = null) {
    const kind = ['ssh', 'openssh', 'local'].includes(body.kind) ? body.kind : 'ssh';
    const label = String(body.label ?? '').trim().slice(0, 40);
    if (!label) throw httpError(400, 'Give the machine a name.');
    const def = {
      id: existing?.id ?? 'm_' + randomToken(5).toLowerCase().replace(/[^a-z0-9]/g, 'x'),
      label,
      kind,
      enabled: body.enabled !== false,
      session: String(body.session ?? '').trim() || undefined,
      socketPath: String(body.socketPath ?? '').trim() || undefined,
      hostKey: FINGERPRINT.test(body.trustFingerprint ?? '') ? body.trustFingerprint : existing?.hostKey,
    };
    if (kind === 'ssh') {
      def.host = String(body.host ?? '').trim();
      def.port = Number(body.port) || 22;
      def.username = String(body.username ?? '').trim();
      if (!def.host || !def.username) throw httpError(400, 'Host and user are required.');
      const moved = existing && (existing.host !== def.host || Number(existing.port) !== def.port);
      if (moved && def.hostKey === existing.hostKey) def.hostKey = undefined;
      const type = ['agent', 'key', 'password', 'vicar-key'].includes(body.auth?.type) ? body.auth.type : 'agent';
      const prev = existing?.auth ?? {};
      def.auth = { type };
      if (type === 'key') {
        def.auth.privateKey = body.auth.privateKey?.trim() ? body.auth.privateKey.trim() + '\n' : prev.privateKey;
        def.auth.passphrase = body.auth.passphrase ? body.auth.passphrase : body.auth.clearPassphrase ? undefined : prev.passphrase;
        if (!def.auth.privateKey) throw httpError(400, 'Paste the private key.');
        try {
          const parsed = ssh2.utils.parseKey(def.auth.privateKey, def.auth.passphrase);
          if (parsed instanceof Error) throw parsed;
        } catch (err) {
          throw httpError(400, `That private key cannot be read: ${err.message}`);
        }
      } else if (type === 'password') {
        def.auth.password = body.auth.password ? body.auth.password : prev.password;
        if (!def.auth.password) throw httpError(400, 'Enter the password.');
      } else if (type === 'vicar-key') {
        def.auth.keyName = 'default';
        if (!vault.getKey('default')) throw httpError(400, 'Generate the Vicar key first.');
      }
    } else if (kind === 'openssh') {
      def.target = String(body.target ?? '').trim();
      def.port = body.port ? Number(body.port) : undefined;
      if (!def.target || /[\s;&|`$]/.test(def.target)) throw httpError(400, 'Enter an SSH target like user@host or a Host alias from ~/.ssh/config.');
    }
    return def;
  }

  async function testMachine(def) {
    const transport =
      def.kind === 'local'
        ? new LocalTransport(def)
        : def.kind === 'openssh'
          ? new OpenSshTransport(def, `test-${randomToken(4)}`)
          : new SshTransport(def, { resolveKey: (n) => vault.getKey(n) });
    try {
      await transport.connect();
      const pong = await herdrRequest(() => transport.open(), 'ping', {}, { timeoutMs: 8000 });
      const agents = await herdrRequest(() => transport.open(), 'agent.list', {}, { timeoutMs: 8000 });
      return { ok: true, version: pong.version, socketPath: transport.socketPath, agents: agents.agents?.length ?? 0, hostKey: transport.seenHostKey ?? null };
    } catch (err) {
      return { ok: false, error: err.message, code: err.code ?? null, fingerprint: err.fingerprint ?? null };
    } finally {
      transport.close();
    }
  }

  function bootstrap() {
    const s = settings.get();
    return {
      version: VERSION,
      hostname: os.hostname(),
      settings: s,
      fleet: { tree: fleet.tree(), summary: fleet.summary() },
      machines: vault.unlocked ? vault.listMachines().map(publicMachine) : [],
      tasks: tasks.recent(),
      transcript: orchestrator.transcript.slice(-80),
      orchestrator: orchestrator.publicState(),
      voice: voiceStatus(),
      secrets: vault.secretNames(),
      vicarKey: vault.unlocked ? (vault.getKey('default')?.publicKey ?? null) : null,
      presets: { openai: OPENAI_PRESETS, acp: ACP_PRESETS, agentKinds: AGENT_KINDS },
      hasSshAgent: Boolean(process.env.SSH_AUTH_SOCK),
    };
  }

  function findSession(id) {
    const slash = id.indexOf('/');
    const machine = fleet.get(id.slice(0, slash));
    if (!machine || machine.status !== 'online') throw httpError(409, 'That machine is not connected.');
    const paneId = id.slice(slash + 1);
    const agent = machine.snapshot.agents.find((a) => a.pane_id === paneId);
    const pane = machine.snapshot.panes.find((p) => p.pane_id === paneId);
    if (!pane && !agent) throw httpError(404, 'Session not found.');
    return { machine, paneId, agent };
  }

  // --- routes -----------------------------------------------------------------

  const r = new Router();

  r.on('GET', '/api/status', (ctx) => ({ setup: auth.isSetUp(), authenticated: ctx.authed, unlocked: vault.unlocked, version: VERSION }), { auth: false });

  r.on(
    'POST',
    '/api/setup',
    async (ctx) => {
      const token = await auth.setup(ctx.body.password);
      ctx.setSession(token);
      fleet.syncFromVault();
      return { ok: true };
    },
    { auth: false },
  );

  r.on(
    'POST',
    '/api/login',
    async (ctx) => {
      const token = await auth.login(ctx.body.password, ctx.ip);
      ctx.setSession(token);
      return { ok: true };
    },
    { auth: false },
  );

  r.on('POST', '/api/logout', (ctx) => {
    auth.logout(ctx.token);
    ctx.clearSession();
    return { ok: true };
  });

  r.on('GET', '/api/bootstrap', () => bootstrap());

  r.on('PUT', '/api/settings', (ctx) => {
    const patch = ctx.body ?? {};
    const allowed = ['orchestrator', 'voice', 'notifications', 'memory', 'ui', 'server'];
    const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => allowed.includes(k)));
    if (clean.orchestrator?.claudeCode) {
      delete clean.orchestrator.claudeCode.sessionId;
      delete clean.orchestrator.claudeCode.sessionHost;
    }
    const next = settings.update(clean);
    if (clean.voice?.stt) {
      kroko.stop();
      kroko.warm();
    }
    if (clean.voice?.tts?.dtype) tts.unload();
    if (clean.voice?.tts?.engine === 'kokoro') voice.preload();
    hub.broadcast({ type: 'settings', settings: next });
    hub.broadcast({ type: 'voice', voice: voiceStatus() });
    return { settings: next };
  });

  // Machines
  r.on('GET', '/api/machines', () => vault.listMachines().map(publicMachine));
  r.on('POST', '/api/machines', (ctx) => {
    const def = machineFromBody(ctx.body);
    vault.saveMachine(def);
    return publicMachine(def);
  });
  r.on('PUT', '/api/machines/:id', (ctx) => {
    const existing = vault.getMachine(ctx.params.id);
    if (!existing) throw httpError(404, 'Unknown machine.');
    const def = machineFromBody(ctx.body, existing);
    vault.saveMachine(def);
    return publicMachine(def);
  });
  r.on('DELETE', '/api/machines/:id', (ctx) => {
    vault.deleteMachine(ctx.params.id);
    return { ok: true };
  });
  r.on('POST', '/api/machines/:id/trust', (ctx) => {
    const def = vault.getMachine(ctx.params.id);
    if (!def) throw httpError(404, 'Unknown machine.');
    const fp = String(ctx.body.fingerprint ?? '');
    if (!FINGERPRINT.test(fp)) throw httpError(400, 'Invalid fingerprint.');
    def.hostKey = fp;
    vault.saveMachine(def);
    return publicMachine(def);
  });
  r.on('POST', '/api/machines/:id/reconnect', (ctx) => {
    fleet.get(ctx.params.id)?.kick();
    return { ok: true };
  });
  r.on('POST', '/api/machines/test', async (ctx) => {
    const existing = ctx.body.id ? vault.getMachine(ctx.body.id) : null;
    const def = machineFromBody(ctx.body, existing);
    return testMachine(def);
  });
  r.on('POST', '/api/keys/generate', () => {
    const existing = vault.getKey('default');
    if (existing) return { publicKey: existing.publicKey };
    const pair = ssh2.utils.generateKeyPairSync('ed25519', { comment: `vicar@${os.hostname()}` });
    vault.setKey('default', { privateKey: pair.private, publicKey: pair.public.trim() });
    return { publicKey: pair.public.trim() };
  });
  r.on('GET', '/api/herdr/saved-machines', async () => {
    const out = await new Promise((resolve) => {
      const child = spawn('herdr', ['machine', 'list', '--json'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let s = '';
      child.stdout.on('data', (d) => (s += d));
      child.on('error', () => resolve('[]'));
      child.on('close', () => resolve(s || '[]'));
    });
    try {
      const list = JSON.parse(out);
      return (Array.isArray(list) ? list : list.machines ?? []).map((m) => ({
        label: m.label ?? m.name ?? m.id,
        target: m.ssh_target ?? m.target ?? m.host ?? '',
        session: m.remote_session ?? m.session ?? '',
      }));
    } catch {
      return [];
    }
  });

  // Secrets (API keys). Values are write-only from the browser's point of view.
  r.on('PUT', '/api/secrets/:name', (ctx) => {
    if (!SECRET_NAMES.has(ctx.params.name)) throw httpError(400, 'Unknown secret.');
    vault.setSecret(ctx.params.name, String(ctx.body.value ?? '').trim());
    return { secrets: vault.secretNames() };
  });
  r.on('DELETE', '/api/secrets/:name', (ctx) => {
    vault.setSecret(ctx.params.name, null);
    return { secrets: vault.secretNames() };
  });

  r.on('POST', '/api/password', async (ctx) => {
    const token = await auth.changePassword(ctx.body.current, ctx.body.next);
    ctx.setSession(token);
    return { ok: true };
  });

  // Conversation
  r.on('POST', '/api/say', (ctx) => {
    voice.silence();
    orchestrator.say(String(ctx.body.text ?? ''), { source: 'text' });
    return { ok: true };
  });
  r.on('POST', '/api/conversation/new', () => {
    voice.silence();
    orchestrator.newConversation();
    return { ok: true };
  });
  r.on('POST', '/api/conversation/cancel', () => {
    voice.silence();
    orchestrator.cancel();
    return { ok: true };
  });
  r.on('POST', '/api/confirm/:id', (ctx) => {
    orchestrator.resolveConfirm(ctx.params.id, Boolean(ctx.body.approve));
    return { ok: true };
  });

  // Direct session control from the UI (no orchestrator involved)
  r.on('POST', '/api/sessions/:id/prompt', async (ctx) => {
    const { machine, paneId, agent } = findSession(ctx.params.id);
    const text = String(ctx.body.text ?? '');
    if (!text.trim()) throw httpError(400, 'Empty message.');
    if (agent && ctx.body.raw !== true) {
      await machine.call('agent.prompt', { target: paneId, text });
    } else {
      await machine.call('pane.send_input', { pane_id: paneId, text, keys: ['enter'] });
    }
    return { ok: true };
  });
  r.on('POST', '/api/sessions/:id/keys', async (ctx) => {
    const { machine, paneId } = findSession(ctx.params.id);
    const keys = (Array.isArray(ctx.body.keys) ? ctx.body.keys : []).map(String).slice(0, 12);
    if (!keys.length) throw httpError(400, 'No keys.');
    await machine.call('pane.send_keys', { pane_id: paneId, keys });
    return { ok: true };
  });
  r.on('POST', '/api/sessions/:id/focus', async (ctx) => {
    const { machine, paneId } = findSession(ctx.params.id);
    await machine.call('pane.focus', { pane_id: paneId });
    return { ok: true };
  });

  // Tasks
  r.on('POST', '/api/tasks/:id/dismiss', (ctx) => {
    tasks.dismiss(ctx.params.id);
    return { ok: true };
  });

  // Memory
  r.on('GET', '/api/memory', () => memory.publicState());
  r.on('POST', '/api/memory', (ctx) => {
    const b = ctx.body;
    const res = memory.add({ kind: b.kind, text: b.text, title: b.title, when: b.when, steps: b.steps, actor: 'user' });
    if (res.error) throw httpError(400, res.error);
    return res.item;
  });
  r.on('PUT', '/api/memory/:id', (ctx) => {
    const allowed = ['text', 'title', 'when', 'steps', 'status', 'pinned', 'kind'];
    const patch = Object.fromEntries(Object.entries(ctx.body).filter(([k]) => allowed.includes(k)));
    const res = memory.update(ctx.params.id, patch, { actor: 'user' });
    if (res.error) throw httpError(400, res.error);
    return res.item;
  });
  r.on('DELETE', '/api/memory/:id', (ctx) => {
    const res = memory.remove(ctx.params.id);
    if (res.error) throw httpError(404, res.error);
    return { ok: true };
  });
  r.on('POST', '/api/memory/undo', (ctx) => {
    const res = memory.undo(ctx.body.ledgerId);
    if (res.error) throw httpError(400, res.error);
    return res;
  });
  r.on('POST', '/api/memory/reflect', async () => reflector.run({ force: true }));
  r.on('DELETE', '/api/memory/projects/:key', (ctx) => {
    memory.projects = memory.projects.filter((p) => p.key !== ctx.params.key);
    memory.saveProjects();
    return { ok: true };
  });

  // Which coding-agent CLIs the orchestrator could use, per machine.
  r.on('GET', '/api/orchestrator/agents', async (ctx) => {
    const hostId = ctx.query.get('host') || 'local';
    const hosts = [
      { id: 'local', label: os.hostname(), local: true },
      ...fleet
        .list()
        .filter((m) => m.def.kind === 'ssh')
        .map((m) => ({ id: m.id, label: m.label, local: false, online: m.status === 'online' })),
    ];
    let host;
    try {
      host = orchestrator.host(hostId);
    } catch (err) {
      return { hosts, agents: [], error: err.message };
    }
    try {
      const agents = await detectAgents(host, { refresh: ctx.query.get('refresh') === '1' });
      return { hosts, host: { id: host.id, label: host.label }, agents };
    } catch (err) {
      return { hosts, host: { id: host.id, label: host.label }, agents: [], error: err.message };
    }
  });

  r.on('GET', '/api/voice', () => voiceStatus());
  // Speech models are downloaded on this machine (where Vicar runs).
  r.on('POST', '/api/voice/stt/models/:lang', (ctx) => {
    const lang = ctx.params.lang;
    if (!KROKO_MODELS[lang]) throw Object.assign(new Error(`No Kroko model for "${lang}"`), { status: 400 });
    kroko.installLanguage(lang).catch(() => {}); // progress and errors go out over the socket
    return { ok: true, voice: voiceStatus() };
  });
  r.on('DELETE', '/api/voice/stt/models/:lang', (ctx) => {
    const lang = ctx.params.lang;
    if (!KROKO_MODELS[lang]) throw Object.assign(new Error(`No Kroko model for "${lang}"`), { status: 400 });
    kroko.removeLanguage(lang);
    return { ok: true, voice: voiceStatus() };
  });
  r.on('POST', '/api/voice/test', () => {
    voice.silence();
    voice.speak('Hello, I am Vicar. Tell me what your agents should do next.');
    return { ok: true };
  });

  // --- server -----------------------------------------------------------------

  async function handle(req, res) {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/api/')) return serveStatic(WEB_DIR, req, res);

    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE];
    const secure = Boolean(req.socket.encrypted);
    const ctx = {
      token,
      authed: auth.validate(token),
      ip: req.socket.remoteAddress,
      query: url.searchParams,
      params: {},
      body: {},
      setSession: (t) =>
        res.setHeader('set-cookie', `${SESSION_COOKIE}=${t}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${30 * 24 * 3600}${secure ? '; Secure' : ''}`),
      clearSession: () => res.setHeader('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`),
    };
    const route = r.match(req.method, url.pathname);
    if (!route) return sendJson(res, 404, { error: 'Not found' });
    if (req.method !== 'GET' && !sameOrigin(req)) return sendJson(res, 403, { error: 'Cross-origin request refused' });
    if (route.auth && !ctx.authed) return sendJson(res, 401, { error: 'Sign in first.' });
    try {
      ctx.params = route.params;
      if (req.method !== 'GET') ctx.body = await readJsonBody(req);
      const out = await route.handler(ctx);
      sendJson(res, 200, out ?? { ok: true });
    } catch (err) {
      const status = err.status ?? (err.code === 'agent_blocked' ? 409 : 500);
      if (status >= 500) log.warn(`${req.method} ${url.pathname}: ${err.message}`);
      sendJson(res, status, { error: err.message, code: err.code ?? null });
    }
  }

  async function listen() {
    const s = settings.get().server;
    const port = Number(process.env.VICAR_PORT ?? s.port);
    const host = process.env.VICAR_HOST ?? s.host;
    const useTls = process.env.VICAR_TLS ? process.env.VICAR_TLS !== 'off' : s.tls;
    const server = useTls ? https.createServer(await loadTls(), handle) : http.createServer(handle);
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, 'http://x');
      const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
      if (url.pathname !== '/ws' || !sameOrigin(req) || !auth.validate(token)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        return socket.destroy();
      }
      hub.handleUpgrade(req, socket, head);
    });
    await orchestrator.start();
    fleet.start();
    voice.preload();
    kroko.warm();
    await new Promise((resolve) => server.listen(port, host, resolve));
    const proto = useTls ? 'https' : 'http';
    log.info(`Vicar ${VERSION} listening on ${proto}://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    if (!auth.isSetUp()) log.info('First start: open the page to create your Vicar password.');
    return { server, proto, port };
  }

  async function shutdown() {
    hub.closeAll();
    orchestrator.stop();
    kroko.stop();
    fleet.stopAll();
    vault.lock();
  }

  return { listen, shutdown, settings, vault, auth, fleet, orchestrator, memory, hub, voice, LOCAL_ID };
}
