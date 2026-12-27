// Wires everything together and serves the web app + JSON API.

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import ssh2 from 'ssh2';
import { DATA_DIR, Settings, WEB_DIR, damaged, deepMerge, ensureDir, paths } from './config.js';
import { checkSettings, loosens } from './settings-check.js';
import { noteRunning, noteStopped } from './backup.js';
import { Vault } from './vault.js';
import { Auth, sessionCookie } from './auth.js';
import { Fleet, LOCAL_ID } from './herdr/fleet.js';
import { herdrRequest } from './herdr/rpc.js';
import { Questions } from './herdr/questions.js';
import { Later } from './herdr/later.js';
import { Attachments, IMAGE_TYPES, attachmentIds, withAttachments } from './attachments.js';
import { Usage } from './herdr/usage.js';
import { closeSession as closeAndForget, copyOf, readPane, sendText } from './herdr/pane.js';
import { commitChanges, discardFile, readChanges, readCommit } from './herdr/changes.js';
import { Overlap } from './herdr/overlap.js';
import { Worktrees, worktreeNote } from './herdr/worktrees.js';
import { History } from './orchestrator/history.js';
import { checkPlan } from './orchestrator/tools.js';
import { mayInterrupt } from '../web/js/quiet.js';
import { Schedules } from './schedules.js';
import { newKeyPair } from './herdr/keypair.js';
import { STILL_OPEN, addRemote, listRemotes, plainFolder, remoteKey, removeRemote, testRemote, testShell } from './herdr/remotes.js';
import { readReply } from './herdr/recent.js';
import { renameFromReply } from './herdr/rename.js';
import { describeQuestion } from './herdr/question.js';
import { createTransport } from './herdr/transports.js';
import { Tasks } from './orchestrator/tasks.js';
import { CacheWatch } from './herdr/cache.js';
import { Unread } from './herdr/unread.js';
import { Topics, sessionLabel } from './herdr/topic.js';
import { Orchestrator } from './orchestrator/orchestrator.js';
import { AGENT_KINDS, HARNESSES, detectHarnesses, harnessLabel, harnessPresets, isKnownKind, listModels, modelSupport } from './orchestrator/harnesses.js';
import { Memory } from './memory/memory.js';
import { Reflector } from './memory/reflect.js';
import { Notes } from './memory/notes.js';
import { Plans } from './orchestrator/plans.js';
import { parseCli } from './orchestrator/cli.js';
import { quoted } from './orchestrator/prompt.js';
import { Souffleur } from './souffleur/souffleur.js';
import { SouffleurStore } from './souffleur/store.js';
import { claudeEngine } from './souffleur/engine.js';
import { souffleurRoutes } from './souffleur/routes.js';
import { KrokoService, KROKO_MODELS } from './voice/kroko.js';
import { TtsService } from './voice/tts.js';
import { VoicePipeline } from './voice/pipeline.js';
import { Hub } from './hub.js';
import { Devices } from './devices.js';
import { Notifier } from './notify.js';
import { setupPhones } from './phone.js';
import { Router, SECURITY_HEADERS, clientOf, contentPolicy, hostAllowed, httpError, parseCookies, readJsonBody, requestUrl, sameOrigin, sendFile, sendJson, serveStatic } from './http/http.js';
import { certificateState, loadTls } from './tls.js';
import { randomToken } from './crypto.js';
import { logger } from './log.js';
import { LANGUAGES, setLanguage, tr } from '../web/js/i18n.js';

const log = logger('vicar');
export const VERSION = '0.1.0';

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;

const folderOf = (agent, pane) => agent?.foreground_cwd ?? agent?.cwd ?? pane?.foreground_cwd ?? pane?.cwd ?? null;

const validZone = (zone) => {
  try {
    return Boolean(new Intl.DateTimeFormat('en-US', { timeZone: zone }));
  } catch {
    return false;
  }
};

export async function createApp() {
  ensureDir(DATA_DIR);
  const settings = new Settings();
  setLanguage(settings.get().language);
  settings.onChange((value) => setLanguage(value.language));
  const vault = new Vault();
  const auth = new Auth(vault);
  const fleet = new Fleet({ vault });
  const history = new History(paths.historyDir);
  const tasks = new Tasks(paths.tasks, {
    history,
    where: (id) => {
      const s = fleet.sessions().find((x) => x.id === id);
      return s ? { cwd: s.cwd, machine: s.machine } : {};
    },
  });
  const memory = new Memory({ settings, fleet });
  const worktrees = new Worktrees();
  memory.isCopy = (s) => Boolean(worktrees.of(s.machineId, s.cwd));
  const overlap = new Overlap({ fleet });
  const questions = new Questions({ fleet });
  const usage = new Usage({ fleet });
  const cache = new CacheWatch({ fleet });
  new Topics({ fleet });
  const unread = new Unread({ fleet });
  // "Send when done": prompts that wait for an agent's turn to end.
  const attachments = new Attachments();
  const later = new Later({
    fleet,
    file: paths.later,
    limit: async (session) => (await readStop(session))?.until ?? null,
    send: async (session, text) => {
      const { machine, paneId, agent } = findSession(session.id);
      await sendText(machine, paneId, text, { agent });
    },
  });
  /** Is this agent stopped at its usage limit? Read from its screen now. */
  async function readStop(session) {
    const { machine, paneId } = fleet.locate(session.id);
    const screen = machine && session.agent ? await readPane(machine, paneId, { source: 'visible' }) : '';
    if (screen) usage.observe(session, screen);
    return usage.stoppedUntil(session.id);
  }
  const continueText = () => tr('Continue where you left off.');
  /** Go on after the reset, if the setting says so and nothing else is planned there. */
  async function continueLater(session) {
    if (!settings.get().sessions.continueAfterLimit) return;
    const stop = await readStop(session);
    if (stop && !stop.self && !later.list().some((i) => i.sessionId === session.id)) later.add(session.id, continueText());
  }
  later.on('sent', ({ item, session }) => {
    if (item.task) tasks.create({ sessionId: session.id, sessionLabel: `${session.agent ?? ''} "${sessionLabel(session)}"`.trim(), text: item.text });
  });
  // Where the orchestrator runs, Claude Code is signed in.
  const engine = claudeEngine({ host: () => orchestrator.host(), model: () => settings.get().souffleur.model || 'sonnet' });
  const souffleur = new Souffleur({
    settings,
    memory,
    store: new SouffleurStore(),
    engine,
  });
  const notes = new Notes();
  // What the orchestrator planned: its commands, run at a time or when something comes true.
  const plans = new Plans({
    file: paths.plans,
    fleet,
    zone: () => settings.get().ui.zone || settings.get().notifications.quiet.zone || '',
    execute: (plan) => orchestrator.runPlan(plan),
    obstacle: (plan) => {
      const { args } = parseCli(plan.argv, plan.stdin);
      if (plan.command === 'send' || plan.command === 'later') {
        const s = fleet.sessions().find((x) => x.id === args.session);
        if (s?.status === 'working' || s?.status === 'blocked') return tr('The last run is still working.');
        return s ? nearLimit({ kind: s.agent, machine: s.machineId }) : null;
      }
      if (plan.command !== 'start') return null;
      return nearLimit({ kind: args.kind === 'default' ? '' : args.kind, machine: fleet.findMachine(args.machine)?.id });
    },
  });
  const orchestrator = new Orchestrator({ settings, fleet, tasks, memory, questions, usage, attachments, souffleur, cache, later, plans, notes, worktrees, overlap, history, file: paths.transcript, audit: paths.audit });
  if (history.fresh) {
    // The first start with it: what there still is from before.
    for (const t of tasks.items) history.task(t);
    for (const e of orchestrator.transcript) history.said(e);
  }
  // The review has a model call of its own. Without Claude Code there, the
  // orchestrator's agent does it as a quiet message.
  const think = async (job) => {
    try {
      return await engine(job);
    } catch (err) {
      if (!['missing', 'login', 'offline'].includes(err.code)) throw err;
      const { system, input, schema } = job;
      const out = await orchestrator.reflect({ system, prompt: JSON.stringify(input, null, 1), schema });
      if (!out) throw err;
      return out;
    }
  };
  const reflector = new Reflector({ memory, settings, think });
  settings.onChange(() => reflector.schedule());
  const hub = new Hub({ fleet });
  hub.onScreen = (sessionId, text) => {
    const session = fleet.sessions().find((s) => s.id === sessionId);
    if (session) usage.observe(session, text);
  };
  const kroko = new KrokoService({ settings });
  const tts = new TtsService({ settings });
  settings.onChange(() => tts.ensureGermanVoice());
  tts.ensureGermanVoice();
  const voice = new VoicePipeline({ settings, orchestrator, kroko, tts, hub });
  const devices = new Devices();
  // A new password makes every phone's seal of the vault key old (devices.js).
  vault.on('rekeyed', () => devices.forgetSeals());
  vault.on('locked', () => devices.sealed.clear());
  // Whoever is signed out or unpaired also loses the connections they have open.
  auth.on('revoked', () => hub.dropRevoked());
  devices.on('removed', () => hub.dropRevoked());
  for (const ev of ['unlocked', 'locked']) vault.on(ev, () => hub.broadcast({ type: 'vault', unlocked: vault.unlocked }));
  const notifier = new Notifier({ devices, file: paths.notify, may: (urgent) => mayInterrupt(settings.get().notifications.quiet, urgent) });
  let tlsCert = null; // set by listen(); the phone app pins it

  // --- live updates to browsers ---------------------------------------------

  const fleetState = (sessions) => ({ tree: fleet.tree(), summary: fleet.summary(sessions) });
  let sentFleet = '';
  fleet.on('change', () => {
    const sessions = fleet.sessions();
    const data = JSON.stringify({ type: 'fleet', ...fleetState(sessions) });
    if (data !== sentFleet) {
      sentFleet = data;
      hub.broadcastText(data);
    }
    memory.observeFleet(sessions);
    syncQuestions(sessions);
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
  souffleur.on('state', () => hub.broadcast({ type: 'souffleur', state: souffleur.publicState() }));
  souffleur.on('fallback', ({ session, reason }) => {
    hub.broadcast({ type: 'notice', level: 'warn', text: tr('Souffleur: the task for {label} was sent as written ({reason}).', { label: session.label, reason }) });
  });
  souffleur.store.on('change', (what) => hub.broadcast({ type: 'souffleur.changed', what }));
  kroko.on('status', () => hub.broadcast({ type: 'voice', voice: voiceStatus() }));
  kroko.on('progress', (install) => hub.broadcast({ type: 'voice.install', install }));
  tts.on('status', () => hub.broadcast({ type: 'voice', voice: voiceStatus() }));
  tts.on('progress', (install) => hub.broadcast({ type: 'voice.tts-install', install }));

  /** `text`: a string, or a function for a text that is spoken in another language than shown. */
  function notice(text, { speak = true, level = 'info', urgent = false } = {}) {
    hub.broadcast({ type: 'notice', text: typeof text === 'function' ? text() : text, level });
    if (speak && voice.maySpeakUp(urgent)) voice.speak(text);
  }

  // Agent status transitions -> task ledger, questions, notices, orchestrator summaries.
  const lastNotice = new Map();
  /** True when this notice was given in the last 15 s; otherwise remembers it. */
  function noticedRecently(key) {
    if (Date.now() - (lastNotice.get(key) ?? 0) < 15000) return true;
    lastNotice.set(key, Date.now());
    return false;
  }
  // Whether the orchestrator reports this (it is the one you talk to), or a
  // plain notice does: when reports are off for it, or the orchestrator
  // cannot run right now.
  const shouldReport = ({ report }, task) => (report === 'all' || (report === 'tasks' && Boolean(task))) && orchestrator.canReport();
  questions.on('change', () => hub.broadcast({ type: 'questions', questions: questions.list() }));
  usage.on('change', () => hub.broadcast({ type: 'usage', usage: usage.list() }));
  cache.on('change', (list) => hub.broadcast({ type: 'cache', cache: list }));
  later.on('change', (items) => hub.broadcast({ type: 'later', later: items }));
  fleet.on('agent-status', ({ session, from, to }) => {
    // Vicar's own look at its usage view, not a turn of the agent: shown, not reported.
    const ours = usage.touched(session.id) && to !== 'blocked';
    const task = ours ? null : tasks.onAgentStatus(session.id, to);
    hub.broadcast({ type: 'agent-status', session, from, to, task });
    if (ours) return;
    // What it answered: for the task list, and for the report below.
    const ended = from === 'working' && (to === 'done' || to === 'idle');
    let read = null;
    const reply = () => (read ??= replyOf(session));
    if (ended && task) reply().then((r) => tasks.setResult(task.id, r.final), (err) => log.warn(`reading the reply of ${session.id} failed: ${err.message}`));
    phones.agentStatus(session, from, to, task);
    if (from === 'blocked' && to !== 'blocked') questions.clear(session.id);
    if (to === 'blocked') {
      onBlocked(session, task).catch((err) => log.warn(`reading the question of ${session.id} failed: ${err.message}`));
      return;
    }
    if (from === 'working' && session.agent) continueLater(session).catch((err) => log.warn(`going on after the limit: ${err.message}`));
    if (noticedRecently(`${session.id}:${to}`)) return;
    const n = settings.get().notifications;
    const label = sessionLabel(session);
    // Goes to the orchestrator, which answers in the language Vicar speaks.
    const where = voice.inSpoken(() => tr('{label} on {machine} (session {id}, workspace {workspace})', { label, machine: session.machine, id: session.id, workspace: session.workspace }));
    // A turn ended: "done", or "idle" when its pane was in view in herdr.
    if (ended && n.announceDone) {
      if (shouldReport(n, task)) {
        reportDone(session, task, where, label, reply).catch((err) => log.warn(`reporting on ${session.id} failed: ${err.message}`));
      } else if (to === 'done' || task) {
        notice(() => tr('{label} on {machine} is done.', { label, machine: session.machine }), { speak: Boolean(task) || n.speakUntracked === true });
      }
    }
  });

  /**
   * Start an agent with what the user wrote. Gives its session id as soon as
   * its pane is there; what goes wrong after that is for `onFail`.
   */
  async function startSession(args, onFail = (err) => notice(err.message, { speak: false, level: 'warn' })) {
    let session = null;
    let started;
    const pane = new Promise((resolve) => (started = resolve));
    const done = orchestrator.runner.startForUser(args, {
      onStarted: (id) => started((session = id)),
      // At a sign-in or another startup dialog: the prompt goes out after it.
      onBlocked: (id) => args.prompt && later.add(id, args.prompt, { task: true }),
    });
    done.catch((err) => session && onFail(err));
    await Promise.race([pane, done]);
    return session;
  }

  /** Gives what became of the session's copy of the project, if it had one. */
  async function closeSession(id, { keepCopy = false } = {}) {
    const { machine, paneId } = findSession(id);
    if (orchestrator.brain.isOwnPane(machine.id, paneId)) throw httpError(400, tr('This is the orchestrator itself. Use “New conversation” to start it afresh.'));
    return closeAndForget({ machine, paneId, id }, { later, tasks, questions, worktrees, keepCopy });
  }

  /** Its usage limit is nearly used up, as last read: the rest is for you. */
  function nearLimit(s) {
    const kind = s.kind || settings.get().sessions.agent || 'claude';
    const account = usage.list().accounts.find((a) => a.machineId === (s.machine || 'local') && a.kind === kind);
    const full = account?.limits.find((l) => l.used >= 95 && l.resetsAt > Date.now() && (!l.scope || /^all models$/i.test(l.scope)));
    return full ? tr('Its usage limit is nearly used up.') : null;
  }

  overlap.on('change', (list) => hub.broadcast({ type: 'overlaps', overlaps: list }));
  overlap.on('new', ({ root, sessions: ids }) => {
    const names = fleet.sessions().filter((s) => ids.includes(s.id)).map((s) => sessionLabel(s));
    if (names.length < 2 || noticedRecently(`overlap:${root}:${ids}`)) return;
    notice(tr('{names} work in the same folder and may change the same files: {dir}', { names: names.join(', '), dir: root }), { speak: false, level: 'warn' });
  });
  plans.on('change', (list) => hub.broadcast({ type: 'plans', plans: list }));
  plans.on('trouble', ({ plan, text }) => {
    if (orchestrator.canReport()) return orchestrator.planTrouble(plan, text);
    const title = tr('A plan did not work out');
    notice(`${title}: ${text}`, { speak: false, level: 'warn' });
    notifier.send({ kind: 'tasks', keep: true, key: `p:${plan.id}`, title, body: `${text}\n${plan.what.slice(0, 120)}` });
  });
  // A planned reminder also reaches the phone, in quiet hours too: you picked the time.
  orchestrator.on('reminder', ({ plan, text }) => notifier.send({ asked: true, kind: 'tasks', key: `p:${plan.id}`, title: tr('Reminder'), body: text }));
  notes.on('change', () => hub.broadcast({ type: 'memory.changed' }));

  const schedules = new Schedules({
    file: paths.schedules,
    start: (s, onFail) => {
      const args = Object.fromEntries(['machine', 'cwd', 'kind', 'model', 'effort', 'name', 'prompt'].filter((k) => s[k]).map((k) => [k, s[k]]));
      return startSession({ kind: 'default', ...args }, onFail);
    },
    status: (id) => fleet.sessions().find((x) => x.id === id && x.agent)?.status ?? null,
    close: closeSession,
    obstacle: nearLimit,
  });
  schedules.on('change', (list) => hub.broadcast({ type: 'schedules', schedules: list }));
  schedules.on('trouble', ({ schedule, state, text, paused }) => {
    const title = state === 'failed' ? tr('A scheduled task failed') : tr('A scheduled task was skipped');
    const body = [text, paused ? tr('It is paused now, after three failures in a row.') : '', schedule.prompt.slice(0, 120)].filter(Boolean).join('\n');
    notice(`${title}: ${body}`, { speak: false, level: 'warn' });
    notifier.send({ kind: 'tasks', keep: true, key: `p:${schedule.id}`, title, body });
  });

  /** The last reply of a session, as its transcript or its screen has it. */
  async function replyOf(session) {
    const { machine, paneId } = fleet.locate(session.id);
    if (!machine) return { text: '', tools: 0 };
    return readReply(machine, paneId, {
      agent: session.agent ?? '',
      prompts: machine.promptsFor?.(paneId) ?? [],
      onScreen: (screen) => usage.observe(session, screen),
    });
  }

  /**
   * An agent finished: the orchestrator gets what it was asked and what it
   * answered, and reports to you (thinking along, see prompt.js).
   */
  async function reportDone(session, task, where, label, read) {
    const endedAt = Date.now();
    const reply = await read();
    const text = voice.inSpoken(() => {
      const what = task ? tr('the task "{task}"', { task: task.text.slice(0, 300) }) : tr('its work');
      const lines = [`[Vicar event] ${tr('{where} finished {what}.', { where, what })}`];
      if (reply.text) lines.push(`${tr('Its last reply:')}\n${quoted(reply.text)}`);
      else lines.push(tr('Vicar could not read its reply; read the session if you need it.'));
      lines.push(tr('Report to the user and think along.'));
      if (task) lines.push(`(say --card: ${task.id})`);
      return lines.join('\n');
    });
    // Already seen by the orchestrator in its own turn (it waited for this agent,
    // and herdr may say so a moment before or after): no second report.
    orchestrator.notify(text, {
      valid: () => orchestrator.lookedAt(session.id) < endedAt - 3000,
      label: tr('{label} on {machine} is done.', { label, machine: session.machine }),
      session: session.id,
    });
  }

  // A limit warning on an agent's screen ("Usage limit reached · resets 4pm").
  usage.on('warning', ({ session, text }) => {
    const n = settings.get().notifications;
    const label = sessionLabel(session);
    const at = { label, machine: session.machine, id: session.id, text };
    if (shouldReport(n, true)) orchestrator.notify(voice.inSpoken(() => `[Vicar event] ${tr('{label} on {machine} (session {id}) shows: "{text}". Tell the user in one sentence what this means for its work.', at)}`), { label: tr('{label} on {machine}: {text}', at), session: session.id });
    else notice(() => tr('{label} on {machine}: {text}', at), { level: 'warn' });
  });

  function whereIs(session) {
    const machine = fleet.get(session.machineId);
    if (!machine) return null;
    const label = sessionLabel(session);
    return { machine, paneId: session.paneId, sessionId: session.id, label, machineLabel: session.machine, agent: session.agent };
  }

  /**
   * Keep open questions in step with the fleet: agents that were already
   * waiting when Vicar started (or reconnected) get theirs read quietly, and
   * questions of agents that are gone or no longer blocked are dropped.
   */
  const capturing = new Set();
  function syncQuestions(sessions) {
    const blocked = new Map(sessions.filter((s) => s.status === 'blocked').map((s) => [s.id, s]));
    for (const q of questions.list()) if (!q.orchestrator && !blocked.has(q.sessionId) && !capturing.has(q.sessionId)) questions.clear(q.sessionId);
    for (const s of blocked.values()) {
      if (questions.get(s.id) || capturing.has(s.id)) continue;
      const where = whereIs(s);
      if (!where) continue;
      capturing.add(s.id);
      questions
        .capture(where)
        .catch((err) => log.debug(`reading the question of ${s.id} failed: ${err.message}`))
        .finally(() => capturing.delete(s.id));
    }
  }

  /** An agent waits for an answer: read what it asks, show it, say it. */
  async function onBlocked(session, task) {
    const where = whereIs(session);
    if (!where) return;
    const { label } = where;
    capturing.add(session.id);
    let question;
    try {
      ({ question } = await questions.capture(where));
    } finally {
      capturing.delete(session.id);
    }
    if (!question) return;
    // The status can flip a moment before the dialog is drawn completely.
    if (!question.options.length) {
      await sleep(1200);
      if (!questions.get(session.id)) return;
      ({ question } = await questions.capture(where));
      if (!question) return;
    }
    setTimeout(() => questions.get(session.id) && questions.capture(where).catch(() => {}), 4000).unref?.();

    if (noticedRecently(`${session.id}:blocked:${question.id}`)) return;
    const n = settings.get().notifications;
    if (!n.announceBlocked) return;
    if (shouldReport(n, task)) {
      const at = { label, machine: session.machine, id: session.id };
      const ask = () => question.options.length
        ? tr('Tell the user in one or two short sentences what it asks and the choices. Answer only after they decide, with: answer {id} <option number>.', at) +
          (question.multi ? ` ${tr('Several can be ticked: answer {id} --pick "<numbers>".', at)}` : '')
        : tr('Tell the user in one or two short sentences what it asks. Vicar cannot read it as a list of choices; they answer it in its terminal.', at);
      // Answered before the orchestrator gets to it (by you, or by itself): nothing to report.
      const valid = () => questions.get(session.id)?.id === question.id;
      orchestrator.notify(voice.inSpoken(() => `[Vicar event] ${tr('{label} on {machine} (session {id}) is waiting for an answer.', at)}\n${quoted(describeQuestion(question))}\n${ask()}`), {
        valid,
        label: tr('{label} on {machine} asks: {title}', { ...at, title: question.title }),
        session: session.id,
        urgent: true,
      });
    } else {
      notice(() => spokenQuestion(label, question), { level: 'warn', urgent: true });
    }
  }

  function spokenQuestion(label, q) {
    let text = tr('{label} asks: {title}', { label, title: q.title });
    const labels = q.options.filter((o) => !o.action).map((o) => o.label);
    if (q.multi) text += ` ${tr('You can tick several.')}`;
    else if (labels.length && labels.length <= 4 && labels.every((l) => l.length <= 40)) {
      text += ` ${tr('{first} or {last}?', { first: labels.slice(0, -1).join(', '), last: labels.at(-1) })}`;
    }
    return text;
  }

  // The orchestrator itself stopped at a question in its own terminal.
  orchestrator.on('brain-waiting', (waiting) => {
    const sessionId = orchestrator.brain.sessionId();
    const state = orchestrator.brain.state;
    if (!sessionId || !state) return;
    if (!waiting) return questions.clear(sessionId);
    const machine = fleet.get(state.machineId);
    if (!machine) return;
    const where = { machine, paneId: state.paneId, sessionId, label: 'Orchestrator', machineLabel: machine.label, agent: state.kind, orchestrator: true };
    questions
      .capture(where)
      .then(({ question }) => {
        if (question && !question.options.length) setTimeout(() => questions.get(sessionId) && questions.capture(where).catch(() => {}), 1200).unref?.();
      })
      .catch((err) => log.warn(`reading the orchestrator's question failed: ${err.message}`));
  });

  // --- WebSocket messages ----------------------------------------------------

  hub.on('open', (client) => {
    client.send({ type: 'hello', version: VERSION });
    // Changes since the page loaded its state would not be sent again.
    client.send({ type: 'fleet', ...fleetState(fleet.sessions()) });
    // Someone is here who may talk or listen: get the speech models ready.
    // Without a browser they are never loaded (they need several hundred MB).
    voice.preload();
    if (process.env.VICAR_SPEECH_MODELS !== 'off') kroko.warm();
  });
  hub.on('close', (client) => voice.dropClient(client));
  hub.on('audio', (client, data) => voice.feed(client, data));
  hub.on('message', (client, msg) => {
    switch (msg.type) {
      case 'say':
        voice.silence();
        orchestrator.say(String(msg.text ?? ''), { source: 'text' });
        break;
      case 'seen': // this session is on a screen
        unread.seen(msg.id);
        break;
      case 'stt.start':
        voice.startListening(client, { dictate: msg.dictate === true });
        break;
      case 'stt.stop':
        voice.stopListening(client, { submit: true });
        break;
      case 'stt.text': // the browser recognized it
        voice.heard(client, msg.text, { dictate: msg.dictate === true });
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
      case 'held':
        orchestrator.settleHeld(msg.id, msg.choice);
        break;
      case 'answer':
        voice.silence();
        orchestrator.answerQuestion(msg.id, Number.isInteger(msg.option) ? msg.option : null);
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
    return { stt: kroko.status(), tts: tts.status() };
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
    if (!label) throw httpError(400, tr('Give the machine a name.'));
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
      if (!def.host || !def.username) throw httpError(400, tr('Host and user are required.'));
      const moved = existing && (existing.host !== def.host || Number(existing.port) !== def.port);
      if (moved && def.hostKey === existing.hostKey) def.hostKey = undefined;
      const type = ['agent', 'key', 'password', 'vicar-key'].includes(body.auth?.type) ? body.auth.type : 'agent';
      const prev = existing?.auth ?? {};
      def.auth = { type };
      if (type === 'key') {
        def.auth.privateKey = body.auth.privateKey?.trim() ? body.auth.privateKey.trim() + '\n' : prev.privateKey;
        def.auth.passphrase = body.auth.passphrase ? body.auth.passphrase : body.auth.clearPassphrase ? undefined : prev.passphrase;
        if (!def.auth.privateKey) throw httpError(400, tr('Paste the private key.'));
        try {
          const parsed = ssh2.utils.parseKey(def.auth.privateKey, def.auth.passphrase);
          if (parsed instanceof Error) throw parsed;
        } catch (err) {
          throw httpError(400, tr('That private key cannot be read: {error}', { error: err.message }));
        }
      } else if (type === 'password') {
        // A saved password goes only to the server it was entered for.
        if (!body.auth.password && prev.password && (moved || existing.username !== def.username)) throw httpError(400, tr('The address or user changed: enter the password again.'));
        def.auth.password = body.auth.password ? body.auth.password : prev.password;
        if (!def.auth.password) throw httpError(400, tr('Enter the password.'));
      } else if (type === 'vicar-key') {
        def.auth.keyName = 'default';
        if (!vault.getKey('default')) throw httpError(400, tr('Generate the Vicar key first.'));
      }
    } else if (kind === 'openssh') {
      def.target = String(body.target ?? '').trim();
      def.port = body.port ? Number(body.port) : undefined;
      if (!def.target || def.target.startsWith('-') || /[\s;&|`$]/.test(def.target)) throw httpError(400, tr('Enter an SSH target like user@host or a Host alias from ~/.ssh/config.'));
    }
    return def;
  }

  async function testMachine(def) {
    const transport = createTransport(def, { id: `test-${randomToken(4)}`, resolveKey: (n) => vault.getKey(n) });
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
      fleet: fleetState(fleet.sessions()),
      machines: vault.unlocked ? vault.listMachines().map(publicMachine) : [],
      unlocked: vault.unlocked,
      tasks: tasks.recent(),
      questions: questions.list(),
      usage: usage.list(),
      cache: cache.list(),
      later: later.list(),
      schedules: schedules.list(),
      plans: plans.list(),
      overlaps: overlap.list(),
      transcript: orchestrator.transcript.slice(-80),
      orchestrator: orchestrator.publicState(),
      souffleur: souffleur.publicState(),
      voice: voiceStatus(),
      certificate: certificateState(tlsCert),
      vicarKey: vault.unlocked ? (vault.getKey('default')?.publicKey ?? null) : null,
      presets: { harnesses: harnessPresets() },
      hasSshAgent: Boolean(process.env.SSH_AUTH_SOCK),
      devices: phones.deviceList(),
      damaged,
    };
  }

  function findSession(id) {
    const { machine, paneId } = fleet.locate(id);
    if (!machine) throw httpError(409, tr('That machine is not connected.'));
    const agent = machine.snapshot.agents.find((a) => a.pane_id === paneId);
    const pane = machine.snapshot.panes.find((p) => p.pane_id === paneId);
    if (!pane && !agent) throw httpError(404, tr('Session not found.'));
    return { machine, paneId, agent, pane };
  }

  /**
   * Your text plus the files you attached, copied into the agent's folder.
   * Only for agents: in a plain shell the lines would run as commands.
   */
  async function promptWithFiles(sessionId, text, ids) {
    const { machine, agent, pane } = findSession(sessionId);
    if (!ids.length) return String(text ?? '');
    if (!agent) throw httpError(400, tr('Files can only be attached for agents, not for a plain shell.'));
    return withAttachments(text, await attachments.deliver(ids, { machine, dir: folderOf(agent, pane) }));
  }

  // --- routes -----------------------------------------------------------------

  const r = new Router();
  const phones = setupPhones({ r, devices, notifier, auth, questions, orchestrator, hub, tls: () => tlsCert, vault });

  // You have read which files were damaged at the start.
  r.on('POST', '/api/damaged/seen', () => {
    damaged.length = 0;
    return { ok: true };
  });

  // Before signing in only what the page needs to show the right form.
  r.on('GET', '/api/status', (ctx) => ({ setup: auth.isSetUp(), authenticated: ctx.authed, language: settings.get().language, ...(ctx.authed ? { unlocked: vault.unlocked, version: VERSION } : {}) }), { auth: false });

  // Some changes ask for the password again, unless it was given a moment ago.
  const FRESH_MS = 10 * 60 * 1000;
  const fresh = new Map(); // session token or phone id -> until when
  const who = (ctx) => (ctx.device ? `phone ${ctx.device.id}` : ctx.token);
  const passwordGiven = (key) => {
    for (const [k, until] of fresh) if (until < Date.now()) fresh.delete(k);
    fresh.set(key, Date.now() + FRESH_MS);
  };
  function passwordFirst(ctx) {
    if (!(fresh.get(who(ctx)) > Date.now())) throw Object.assign(httpError(403, tr('Enter your Vicar password for this.')), { code: 'password' });
  }
  /** What reaches other machines: a lost phone is not enough to change it. */
  const notByPhoneAlone = (fn) => (ctx) => {
    if (ctx.device) passwordFirst(ctx);
    return fn(ctx);
  };
  r.on('POST', '/api/verify', async (ctx) => {
    await auth.verifyPassword(ctx.body.password, ctx.ip);
    passwordGiven(who(ctx));
    return { ok: true };
  });

  r.on(
    'POST',
    '/api/setup',
    async (ctx) => {
      const token = await auth.setup(ctx.body.password, ctx.body.code, ctx.ip);
      devices.removeAll(); // phones from before a reset
      passwordGiven(token);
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
      passwordGiven(token);
      ctx.setSession(token);
      return { ok: true };
    },
    { auth: false },
  );

  // The phone app, when the vault is locked and the phone holds no seal yet
  // (paired before phones could open it): the password once, then never again.
  r.on('POST', '/api/unlock', async (ctx) => {
    await auth.verifyPassword(ctx.body.password, ctx.ip);
    if (ctx.device) phoneOpensVault(ctx.device, ctx.bearer);
    return { unlocked: vault.unlocked };
  });

  // Everyone out: every browser, and the phones too if you say so.
  r.on('POST', '/api/logout-everywhere', (ctx) => {
    if (ctx.body.phones === true) devices.removeAll();
    auth.signOutAll();
    if (!ctx.device) ctx.setSession(auth.createSession());
    return { ok: true };
  });

  // Until the password is typed again, nothing opens the vault, no phone either.
  r.on('POST', '/api/lock', (ctx) => {
    vault.lock();
    devices.forgetSeals();
    auth.signOutAll();
    ctx.clearSession();
    return { ok: true };
  });

  r.on('POST', '/api/logout', (ctx) => {
    auth.logout(ctx.token);
    ctx.clearSession();
    return { ok: true };
  });

  r.on('GET', '/api/bootstrap', (ctx) => {
    // The clock the orchestrator plans by is yours, not the server's.
    const zone = ctx.query.get('zone');
    if (zone && zone !== settings.get().ui.zone && validZone(zone)) settings.update({ ui: { zone } });
    return bootstrap();
  });

  // Answer an agent's question by choosing one of its options (0-based).
  r.on('POST', '/api/questions/answer', async (ctx) => {
    const { session, option, id, text, pick } = ctx.body ?? {};
    // What the orchestrator itself asks: a button on a phone's notification.
    if (session === 'orchestrator') {
      if (!orchestrator.answerQuestion(id, option)) throw httpError(409, tr('This question is no longer open.'));
      return { ok: true };
    }
    const picks = Array.isArray(pick) && pick.length <= 50 && pick.every(Number.isInteger) ? pick : undefined;
    if (typeof session !== 'string' || (!Number.isInteger(option) && !picks)) throw httpError(400, 'session and option (or pick) are required');
    try {
      const res = await questions.answer(session, option, {
        // Without one (an old page): not the question that is open now, whatever it is.
        id: typeof id === 'string' ? id : 'unknown',
        text: typeof text === 'string' ? text : undefined,
        pick: picks,
      });
      return { ok: true, answered: res.answered, status: res.status };
    } catch (err) {
      throw httpError(409, err.message);
    }
  });

  // Read an agent's usage limits from its own usage view (on request only).
  r.on('POST', '/api/usage/check', async (ctx) => {
    const { session, orchestrator: own } = ctx.body ?? {};
    try {
      if (own) return { account: await orchestrator.checkUsage(usage) };
      if (typeof session !== 'string') throw httpError(400, 'session is required');
      const { session: s, machine } = fleet.resolve(session);
      return { account: await usage.check({ machine, paneId: s.paneId, session: s }) };
    } catch (err) {
      throw err.status ? err : httpError(409, err.message);
    }
  });

  r.on('POST', '/api/questions/refresh', async (ctx) => {
    const session = ctx.body?.session;
    if (typeof session !== 'string') throw httpError(400, 'session is required');
    return { question: await questions.refresh(session) };
  });

  r.on('PUT', '/api/settings', (ctx) => {
    const clean = checkSettings(ctx.body ?? {});
    if (clean.language !== undefined) {
      // The mode sets what is listened for and what the agent answers in; both
      // can still be changed on their own.
      clean.voice = deepMerge({ stt: { language: clean.language }, tts: { language: '' } }, clean.voice ?? {});
      clean.orchestrator = deepMerge({ language: LANGUAGES[clean.language].agent }, clean.orchestrator ?? {});
    }
    const spoken = clean.voice?.tts?.language;
    if (spoken !== undefined) {
      // What Vicar speaks is what the orchestrator answers in.
      const lang = spoken || clean.language || settings.get().language;
      if (LANGUAGES[lang]) clean.orchestrator = deepMerge({ language: LANGUAGES[lang].agent }, clean.orchestrator ?? {});
    }
    for (const [kind, e] of Object.entries(clean.sessions?.efforts ?? {})) if (e && !modelSupport(kind).efforts.includes(e)) throw httpError(400, 'Unknown effort level.');
    if (loosens(clean, settings.get())) passwordFirst(ctx);
    const next = settings.update(clean);
    if (clean.voice?.stt) {
      kroko.stop();
      kroko.warm();
    }
    // Free what is no longer used (another precision, engine or language) and
    // load what now is.
    if (clean.voice?.tts?.dtype || clean.voice?.tts?.engine || spoken !== undefined || clean.language) tts.unload();
    if (clean.voice?.tts || clean.language) voice.preload();
    hub.broadcast({ type: 'settings', settings: next });
    hub.broadcast({ type: 'voice', voice: voiceStatus() });
    return { settings: next };
  });

  // Machines
  r.on('GET', '/api/machines', () => vault.listMachines().map(publicMachine));
  r.on('POST', '/api/machines', notByPhoneAlone((ctx) => {
    const def = machineFromBody(ctx.body);
    vault.saveMachine(def);
    return publicMachine(def);
  }));
  r.on('PUT', '/api/machines/:id', notByPhoneAlone((ctx) => {
    const existing = vault.getMachine(ctx.params.id);
    if (!existing) throw httpError(404, tr('Unknown machine.'));
    const def = machineFromBody(ctx.body, existing);
    vault.saveMachine(def);
    return publicMachine(def);
  }));
  r.on('DELETE', '/api/machines/:id', notByPhoneAlone((ctx) => {
    vault.deleteMachine(ctx.params.id);
    return { ok: true };
  }));
  r.on('POST', '/api/machines/:id/trust', notByPhoneAlone((ctx) => {
    const def = vault.getMachine(ctx.params.id);
    if (!def) throw httpError(404, tr('Unknown machine.'));
    const fp = String(ctx.body.fingerprint ?? '');
    if (!FINGERPRINT.test(fp)) throw httpError(400, tr('Invalid fingerprint.'));
    def.hostKey = fp;
    vault.saveMachine(def);
    return publicMachine(def);
  }));
  r.on('POST', '/api/machines/:id/reconnect', (ctx) => {
    fleet.get(ctx.params.id)?.kick();
    return { ok: true };
  });
  r.on('POST', '/api/machines/test', async (ctx) => {
    const existing = ctx.body.id ? vault.getMachine(ctx.body.id) : null;
    const def = machineFromBody(ctx.body, existing);
    return testMachine(def);
  });
  // Machines whose agents run here (herdr/remotes.js).
  const remoteCall = (fn) => async (ctx) => {
    try {
      return await fn(ctx);
    } catch (err) {
      throw err.status ? err : Object.assign(httpError(err.code === STILL_OPEN ? 409 : 400, err.message), { code: err.code === STILL_OPEN ? 'still_open' : null });
    }
  };
  const knownRemote = (id) => {
    if (!listRemotes().some((x) => x.id === id)) throw httpError(404, tr('Unknown machine.'));
    return id;
  };
  r.on('POST', '/api/remotes/key', notByPhoneAlone(remoteCall((ctx) => {
    const id = String(ctx.body.id ?? '');
    if (id === LOCAL_ID || listRemotes().some((x) => x.id === id)) throw httpError(409, tr('There is already a machine with this name.'));
    return { publicKey: remoteKey(id) };
  })));
  r.on('POST', '/api/remotes', notByPhoneAlone(remoteCall((ctx) => {
    const b = ctx.body;
    const id = String(b.id ?? '');
    if (listRemotes().some((x) => x.id === id)) throw httpError(409, tr('There is already a machine with this name.'));
    addRemote({ id, label: String(b.label ?? '').trim().slice(0, 40) || id, host: String(b.host ?? '').trim(), username: String(b.username ?? '').trim(), port: Number(b.port || 22), hostKeys: String(b.hostKeys ?? '') });
    fleet.syncRemotes();
    return { ok: true };
  })));
  // The connection, and with a folder the whole way an agent's commands take.
  r.on('POST', '/api/remotes/:id/test', notByPhoneAlone(remoteCall(async (ctx) => {
    const id = knownRemote(ctx.params.id);
    const folder = String(ctx.body.folder ?? '').trim();
    if (folder && !folder.startsWith('/')) throw httpError(400, tr('Give the folder as a full path.'));
    await testRemote(id);
    const host = folder ? await testShell(id, plainFolder(folder)) : null;
    fleet.get(id)?.kick();
    return { ok: true, host };
  })));
  r.on('DELETE', '/api/remotes/:id', notByPhoneAlone(remoteCall((ctx) => {
    const id = knownRemote(ctx.params.id);
    const open = fleet.get(id)?.snapshot.panes.length ?? 0;
    removeRemote(id, { force: ctx.query.get('force') === '1', open });
    fleet.syncRemotes();
    return { ok: true };
  })));

  r.on('POST', '/api/keys/generate', () => {
    const existing = vault.getKey('default');
    if (existing) return { publicKey: existing.publicKey };
    const pair = newKeyPair(`vicar@${os.hostname()}`);
    vault.setKey('default', { privateKey: pair.private, publicKey: pair.public.trim() });
    return { publicKey: pair.public.trim() };
  });
  r.on('GET', '/api/herdr/saved-machines', async () => {
    const out = await new Promise((resolve) => {
      const child = spawn('herdr', ['machine', 'list', '--json'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let s = '';
      child.stdout.setEncoding('utf8');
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

  r.on('POST', '/api/password', async (ctx) => {
    const token = await auth.changePassword(ctx.body.current, ctx.body.next, ctx.ip);
    if (ctx.body.phones === true) devices.removeAll();
    passwordGiven(token);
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

  // A task for when an agent, or the step before, is done. As `vicar plan` does it.
  r.on('POST', '/api/plans', (ctx) => {
    const b = ctx.body;
    for (const k of ['done', 'after', 'session', 'machine', 'cwd', 'kind', 'name', 'model', 'effort', 'prompt']) if (b[k] !== undefined && typeof b[k] !== 'string') throw httpError(400, `${k} must be text`);
    const prompt = b.prompt?.trim();
    if (!prompt) throw httpError(400, tr('Say what the agent should do.'));
    const when = b.after ? ['--after', b.after] : ['--done', b.done ?? ''];
    let run;
    if (b.session) run = ['send', b.session, '-', '--anyway'];
    else {
      if (!/^[/~]/.test(b.cwd ?? '')) throw httpError(400, tr('Give the folder as a full path, or starting with ~.'));
      run = ['start', b.kind || 'default', b.cwd.trim(), '--prompt', '-', ...['machine', 'name', 'model', 'effort'].flatMap((k) => (b[k]?.trim() ? [`--${k}`, b[k].trim()] : [])), ...(b.worktree === true ? ['--worktree'] : [])];
    }
    try {
      const { args } = parseCli(['plan', ...when, '--', ...run], prompt);
      const { argv, stdin, ...plan } = plans.add(checkPlan(args, { plans, fleet, cache }));
      return { plan };
    } catch (err) {
      throw httpError(400, err.message);
    }
  });
  // What was done and said (orchestrator/history.js), and what the orchestrator ran (audit.js).
  const page = (ctx) => ({ query: String(ctx.query.get('q') ?? '').slice(0, 200), before: Number(ctx.query.get('before')) || undefined });
  r.on('GET', '/api/history', (ctx) => history.find({ ...page(ctx), type: ctx.query.get('type') === 'talk' ? 'talk' : 'task' }));
  r.on('DELETE', '/api/history', notByPhoneAlone(() => {
    history.clear();
    return { ok: true };
  }));
  r.on('GET', '/api/audit', (ctx) => orchestrator.audit.find({ ...page(ctx), outcome: ctx.query.get('outcome') || null }));

  // What the orchestrator planned (vicar plan).
  r.on('DELETE', '/api/plans/:id', (ctx) => ({ ok: plans.remove(ctx.params.id) }));

  // Scheduled tasks. These you make yourself; the orchestrator has its plans.
  const scheduleCall = (fn) => {
    try {
      const schedule = fn();
      if (!schedule) throw httpError(404, tr('That scheduled task is gone.'));
      return { schedule };
    } catch (err) {
      throw err.status ? err : httpError(400, err.message);
    }
  };
  r.on('POST', '/api/schedules', (ctx) => scheduleCall(() => schedules.add(ctx.body)));
  r.on('PUT', '/api/schedules/:id', (ctx) => scheduleCall(() => schedules.update(ctx.params.id, ctx.body)));
  r.on('DELETE', '/api/schedules/:id', (ctx) => ({ ok: schedules.remove(ctx.params.id) }));
  r.on('POST', '/api/schedules/:id/run', async (ctx) => {
    if (!schedules.get(ctx.params.id)) throw httpError(404, tr('That scheduled task is gone.'));
    try {
      const session = await schedules.run(ctx.params.id);
      if (!session) throw new Error(schedules.get(ctx.params.id)?.last?.text ?? tr('It is already starting.'));
      return { session };
    } catch (err) {
      throw httpError(409, err.message);
    }
  });

  // Start an agent yourself. Answers as soon as its pane is there; it gets
  // the prompt once it is ready.
  r.on('POST', '/api/sessions', async (ctx) => {
    const b = ctx.body ?? {};
    const args = {};
    for (const k of ['machine', 'cwd', 'kind', 'name', 'model', 'effort', 'prompt']) {
      if (b[k] !== undefined && typeof b[k] !== 'string') throw httpError(400, `${k} must be text`);
      if (b[k]?.trim()) args[k] = k === 'prompt' ? b[k] : b[k].trim();
    }
    args.kind ??= 'default';
    if (b.worktree === true) args.worktree = true;
    if (!/^[/~]/.test(args.cwd ?? '')) throw httpError(400, tr('Give the folder as a full path, or starting with ~.'));
    try {
      return { session: await startSession(args) };
    } catch (err) {
      throw httpError(400, err.message);
    }
  });

  // Direct session control from the UI (no orchestrator involved)
  r.on('POST', '/api/sessions/:id/prompt', async (ctx) => {
    const { machine, paneId, agent } = findSession(ctx.params.id);
    const ids = attachmentIds(ctx.body.attachments);
    if (!String(ctx.body.text ?? '').trim() && !ids.length) throw httpError(400, tr('Empty message.'));
    const text = await promptWithFiles(ctx.params.id, ctx.body.text, ids);
    await sendText(machine, paneId, text, { agent: agent && ctx.body.raw !== true });
    return { ok: true };
  });
  r.on('POST', '/api/sessions/:id/later', async (ctx) => {
    const ids = attachmentIds(ctx.body?.attachments);
    // The files go over now; the prompt naming them waits.
    const text = ids.length ? await promptWithFiles(ctx.params.id, ctx.body?.text, ids) : ctx.body?.text;
    try {
      return { item: later.add(ctx.params.id, text) };
    } catch (err) {
      throw httpError(400, err.message);
    }
  });

  // Attachments: upload first (the body is the file), then name them in a prompt.
  // `?to=orchestrator` adds the file to your next message to the orchestrator.
  r.on(
    'POST',
    '/api/attachments',
    async (ctx) => {
      const meta = await attachments.receive(ctx.req, { name: ctx.query.get('name'), type: ctx.req.headers['content-type'] });
      if (ctx.query.get('to') === 'orchestrator') {
        try {
          orchestrator.attach(meta);
        } catch (err) {
          attachments.remove(meta.id);
          throw httpError(400, err.message);
        }
      }
      return meta;
    },
    { rawBody: true },
  );
  r.on('GET', '/api/attachments/:id', (ctx) => {
    const meta = attachments.get(ctx.params.id);
    if (!meta) throw httpError(404, tr('That file is no longer there.'));
    const inline = IMAGE_TYPES.has(meta.type);
    ctx.raw = true;
    ctx.res.writeHead(200, {
      'content-type': inline ? meta.type : 'application/octet-stream',
      'content-length': meta.size,
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
      'cache-control': 'private, max-age=86400',
    });
    sendFile(attachments.file(meta.id), ctx.res);
  });
  r.on('DELETE', '/api/attachments/:id', (ctx) => {
    orchestrator.detach(ctx.params.id);
    attachments.remove(ctx.params.id);
    return { ok: true };
  });
  // What changed in its folder (git), or what one of its last commits did.
  r.on('GET', '/api/sessions/:id/changes', async (ctx) => {
    const { machine, agent, pane } = findSession(ctx.params.id);
    const dir = folderOf(agent, pane);
    const commit = ctx.query.get('commit');
    if (commit !== null && !/^[0-9a-f]{4,64}$/.test(commit)) throw httpError(400, 'Not a commit.');
    try {
      return commit ? await readCommit(machine, dir, commit) : await readChanges(machine, dir);
    } catch (err) {
      throw httpError(409, err.message);
    }
  });
  // `seen` says which state you were shown: another one is not touched.
  const changesCall = (fn) => async (ctx) => {
    const { machine, agent, pane } = findSession(ctx.params.id);
    if (typeof ctx.body.seen !== 'string') throw httpError(400, 'seen is required');
    try {
      return await fn(machine, folderOf(agent, pane), ctx.body);
    } catch (err) {
      throw httpError(409, err.message);
    }
  };
  r.on('POST', '/api/sessions/:id/changes/commit', changesCall(commitChanges));
  r.on('POST', '/api/sessions/:id/changes/discard', changesCall(discardFile));
  // The copy of the project it works in: what closing the session would do with it.
  r.on('GET', '/api/sessions/:id/worktree', async (ctx) => {
    const { machine, paneId } = findSession(ctx.params.id);
    const copy = copyOf({ machine, paneId }, worktrees);
    const now = copy && (await worktrees.look(machine, copy).catch(() => ({ dirty: true, commits: 0 })));
    return { worktree: now ? { path: copy.path, branch: copy.branch, ...now } : null };
  });
  // Stopped at its usage limit: go on once that resets.
  r.on('POST', '/api/sessions/:id/continue', async (ctx) => {
    const session = fleet.sessions().find((s) => s.id === ctx.params.id);
    if (!session) throw httpError(404, tr('Session not found.'));
    if (!(await readStop(session))) throw httpError(409, tr('This agent is not stopped at a usage limit (any more).'));
    return { item: later.add(session.id, continueText()) };
  });
  // Held back since a restart: send it after all.
  r.on('POST', '/api/later/:id/release', (ctx) => {
    if (!later.release(ctx.params.id)) throw httpError(404, tr('That message was already sent.'));
    return { ok: true };
  });
  r.on('DELETE', '/api/later/:id', (ctx) => {
    if (!later.cancel(ctx.params.id)) throw httpError(404, tr('That message was already sent.'));
    return { ok: true };
  });
  r.on('POST', '/api/sessions/:id/keys', async (ctx) => {
    const { machine, paneId } = findSession(ctx.params.id);
    const keys = (Array.isArray(ctx.body.keys) ? ctx.body.keys : []).map(String).slice(0, 12);
    if (!keys.length) throw httpError(400, tr('No keys.'));
    // herdr names no page keys; they go in as the terminal's own sequences.
    for (const run of keyRuns(keys)) {
      if (run.raw) await machine.call('pane.send_input', { pane_id: paneId, text: run.raw, keys: [] });
      else await machine.call('pane.send_keys', { pane_id: paneId, keys: run.keys });
    }
    return { ok: true };
  });
  // A new name from what its agent said last.
  r.on('POST', '/api/sessions/:id/rename', async (ctx) => {
    const { machine, paneId } = findSession(ctx.params.id);
    // The orchestrator is found by its name.
    if (fleet.hidden(machine.id, paneId)) throw httpError(409, tr('The orchestrator keeps its name.'));
    try {
      return { name: await renameFromReply({ machine, paneId, engine }) };
    } catch (err) {
      throw httpError(409, err.message);
    }
  });
  // You close a session yourself (the web UI asked first).
  r.on('DELETE', '/api/sessions/:id', async (ctx) => {
    const copy = await closeSession(ctx.params.id, { keepCopy: ctx.query.get('keep') === '1' });
    return { ok: true, note: worktreeNote(copy) };
  });
  r.on('POST', '/api/sessions/:id/focus', async (ctx) => {
    const { machine, paneId } = findSession(ctx.params.id);
    await machine.call('pane.focus', { pane_id: paneId });
    return { ok: true };
  });

  // Tasks
  r.on('POST', '/api/tasks/dismiss-finished', () => ({ dismissed: tasks.dismissFinished() }));
  r.on('POST', '/api/tasks/:id/dismiss', (ctx) => {
    tasks.dismiss(ctx.params.id);
    return { ok: true };
  });

  // Memory
  r.on('GET', '/api/memory', () => ({ ...memory.publicState(), pages: notes.publicState() }));
  // The second brain: a note's text only when you open it.
  const noteCall = (fn) => {
    try {
      return fn();
    } catch (err) {
      throw httpError(400, err.message);
    }
  };
  r.on('GET', '/api/notes/:title', (ctx) => {
    const note = notes.get(ctx.params.title);
    if (!note) throw httpError(404, tr('That note is gone.'));
    return { title: note.title, text: note.text };
  });
  r.on('PUT', '/api/notes/:title', (ctx) => noteCall(() => notes.write(ctx.params.title, ctx.body.text, { replace: true, fresh: ctx.body.fresh === true })));
  r.on('DELETE', '/api/notes/:title', (ctx) => ({ ok: notes.remove(ctx.params.title) }));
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
  r.on('POST', '/api/memory/reflect', async () => {
    try {
      return await reflector.run();
    } catch (err) {
      throw httpError(502, err.message);
    }
  });
  r.on('DELETE', '/api/memory/projects/:key', (ctx) => {
    memory.projects = memory.projects.filter((p) => p.key !== ctx.params.key);
    memory.saveProjects();
    return { ok: true };
  });

  // Where the orchestrator agent can run, and which agents each machine has.
  r.on('GET', '/api/orchestrator/options', async (ctx) => {
    const machineId = ctx.query.get('machine') || LOCAL_ID;
    const machines = fleet.list().map((m) => ({
      id: m.id,
      label: m.label,
      local: m.id === LOCAL_ID,
      online: m.status === 'online',
      // Needs a way to write the agent's folder and reach Vicar: local, or Vicar's own SSH.
      usable: m.id === LOCAL_ID || m.def.kind === 'ssh',
    }));
    const machine = fleet.get(machineId);
    if (!machine) return { machines, kinds: [], error: tr('That machine is not connected to Vicar.') };
    const used = new Map();
    for (const s of fleet.sessions().filter((x) => x.machineId === machine.id)) used.set(s.agent, (used.get(s.agent) ?? 0) + 1);
    let found = null;
    let error = null;
    try {
      found = await detectHarnesses(orchestrator.hostFor(machine), { refresh: ctx.query.get('refresh') === '1' });
    } catch (err) {
      error = err.message;
    }
    const kinds = AGENT_KINDS.map((kind) => ({
      kind,
      label: harnessLabel(kind),
      installed: found ? Boolean(found.get(kind)?.installed) || used.has(kind) : null,
      signedIn: found?.get(kind)?.signedIn ?? null,
      used: used.get(kind) ?? 0,
      login: HARNESSES[kind]?.login ?? null,
      model: Boolean(modelSupport(kind)),
      ...modelSupport(kind),
    }));
    return { machines, machine: { id: machine.id, label: machine.label }, kinds, error };
  });

  // The models an agent offers on a machine (for Settings → Orchestrator).
  r.on('GET', '/api/orchestrator/models', async (ctx) => {
    const kind = ctx.query.get('kind') ?? '';
    if (!isKnownKind(kind)) throw httpError(400, 'Unknown agent.');
    const support = modelSupport(kind);
    if (!support) return { kind, supported: false, models: [], error: null };
    const machine = fleet.get(ctx.query.get('machine') || LOCAL_ID);
    if (!machine) return { kind, supported: true, ...support, models: support.suggest, error: tr('That machine is not connected to Vicar.') };
    const { models, error } = await listModels(orchestrator.hostFor(machine), kind, { refresh: ctx.query.get('refresh') === '1' });
    return { kind, supported: true, ...support, models, error };
  });

  r.on('GET', '/api/voice', () => voiceStatus());
  // Speech models are downloaded on this machine (where Vicar runs).
  // A model by key: the language for the fast one ("de"), "de-accurate" for the other.
  r.on('POST', '/api/voice/stt/models/:key', (ctx) => {
    const key = ctx.params.key;
    if (!KROKO_MODELS[key]) throw httpError(400, `No Kroko model "${key}"`);
    kroko.download(key).catch(() => {}); // progress and errors go out over the socket
    return { ok: true, voice: voiceStatus() };
  });
  r.on('DELETE', '/api/voice/stt/models/:key', (ctx) => {
    const key = ctx.params.key;
    if (!KROKO_MODELS[key]) throw httpError(400, `No Kroko model "${key}"`);
    kroko.remove(key);
    return { ok: true, voice: voiceStatus() };
  });
  // The German voice: one model with all its voices.
  r.on('POST', '/api/voice/tts/german', () => {
    tts.installGermanVoice().catch(() => {}); // progress and errors go out over the socket
    return { ok: true, voice: voiceStatus() };
  });
  r.on('DELETE', '/api/voice/tts/german', () => {
    try {
      tts.removeGermanVoice();
    } catch (err) {
      throw httpError(409, err.message);
    }
    return { ok: true, voice: voiceStatus() };
  });
  r.on('POST', '/api/voice/test', () => {
    voice.silence();
    voice.speak(() => tr('Hello, I am Vicar. Tell me what your agents should do next.'));
    return { ok: true };
  });

  souffleurRoutes(r, souffleur);

  // --- server -----------------------------------------------------------------

  /** Nothing a client sends may end the process: whatever goes wrong becomes its answer. */
  async function handle(req, res) {
    try {
      await answer(req, res);
    } catch (err) {
      if (!err.status) log.warn(`${req.method} ${req.url}: ${err.message}`);
      sendJson(res, err.status ?? 500, { error: err.message });
    }
  }

  async function answer(req, res) {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    res.setHeader('content-security-policy', contentPolicy(req.headers.host));
    if (!hostAllowed(req)) return sendJson(res, 421, { error: 'This name does not lead to Vicar (see VICAR_ALLOWED_HOSTS).' });
    const url = requestUrl(req);
    if (!url.pathname.startsWith('/api/')) return serveStatic(WEB_DIR, req, res);

    const { ip, secure } = clientOf(req);
    const cookie = (value, maxAge) => res.setHeader('set-cookie', `${sessionCookie(secure)}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
    const { token, bearer, device, authed } = identify(req);
    const ctx = {
      req,
      res,
      token,
      device,
      bearer,
      raw: false, // set by handlers that answer on their own (streams, redirects, files)
      authed,
      ip,
      query: url.searchParams,
      params: {},
      body: {},
      setSession: (t) => cookie(t, 30 * 24 * 3600),
      clearSession: () => cookie('', 0),
    };
    const route = r.match(req.method, url.pathname);
    if (!route) return sendJson(res, 404, { error: 'Not found' });
    if (req.method !== 'GET' && !sameOrigin(req)) return sendJson(res, 403, { error: 'Cross-origin request refused' });
    if (route.auth && !ctx.authed) return sendJson(res, 401, { error: tr('Sign in first.') });
    try {
      ctx.params = route.params;
      if (req.method !== 'GET' && !route.rawBody) ctx.body = await readJsonBody(req);
      const out = await route.handler(ctx);
      if (!ctx.raw) sendJson(res, 200, out ?? { ok: true });
    } catch (err) {
      const status = err.status ?? (err.code === 'agent_blocked' ? 409 : 500);
      if (status >= 500) log.warn(`${req.method} ${url.pathname}: ${err.message}`);
      sendJson(res, status, { error: err.message, code: err.code ?? null });
    }
  }

  /** Who sends a request: a browser that is signed in, or a paired phone. */
  function identify(req) {
    const token = parseCookies(req.headers.cookie)[sessionCookie(clientOf(req).secure)];
    // The phone app signs its own requests with its device token.
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const device = bearer ? devices.verify(bearer) : null;
    if (device) phoneOpensVault(device, bearer);
    return { token, bearer, device, authed: auth.validate(token) || Boolean(device) };
  }

  /** A paired phone opens the vault after a restart, as signing in does (devices.js). */
  function phoneOpensVault(device, token) {
    try {
      if (devices.keepVault(device, token, vault)) log.info(`vault opened by the paired phone "${device.name}"`);
    } catch (err) {
      log.warn(`phone vault seal: ${err.message}`);
    }
  }

  async function listen() {
    const s = settings.get().server;
    const port = Number(process.env.VICAR_PORT ?? s.port);
    const host = process.env.VICAR_HOST ?? s.host;
    const useTls = process.env.VICAR_TLS ? process.env.VICAR_TLS !== 'off' : s.tls;
    const tls = useTls ? await loadTls() : null;
    tlsCert = tls?.cert ?? null;
    const good = certificateState(tlsCert);
    if (good?.soon) log.warn(`the TLS certificate is good for ${good.days} more days${good.own ? '; "vicar renew-certificate" makes a new one' : ''}`);
    const server = useTls ? https.createServer(tls, handle) : http.createServer(handle);
    server.on('upgrade', (req, socket, head) => {
      socket.on('error', () => {}); // gone before it was answered
      try {
        upgrade(req, socket, head);
      } catch (err) {
        if (!err.status) log.warn(`${req.url}: ${err.message}`);
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      }
    });
    const upgrade = (req, socket, head) => {
      const url = requestUrl(req);
      const { token, device, authed } = identify(req);
      if (url.pathname !== '/ws' || !hostAllowed(req) || !sameOrigin(req) || !authed) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        return socket.destroy();
      }
      hub.handleUpgrade(req, socket, head, () => (device ? Boolean(devices.get(device.id)) : auth.validate(token)));
    };
    noteRunning();
    await orchestrator.start();
    fleet.start();
    schedules.begin();
    plans.begin();
    await new Promise((resolve, reject) => server.once('error', reject).listen(port, host, resolve));
    const proto = useTls ? 'https' : 'http';
    log.info(`Vicar ${VERSION} listening on ${proto}://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    if (!auth.isSetUp()) console.log(`\nFirst start: open the page and create your Vicar password.\nSetup code: ${auth.setupCode()}\n`); // whatever the log level is
    return { server, proto, port };
  }

  async function shutdown() {
    later.close();
    overlap.stop();
    schedules.stop();
    plans.stop();
    reflector.stop();
    notifier.closeAll();
    hub.closeAll();
    orchestrator.stop();
    kroko.stop();
    fleet.stopAll();
    vault.lock();
    noteStopped();
  }

  return { listen, shutdown };
}

// Keys herdr has no name for, as the escape sequences a terminal sends. Agents
// with a view of their own (Claude Code, OpenCode) scroll it with these.
const RAW_KEYS = { pageup: '\x1b[5~', pagedown: '\x1b[6~', 'ctrl+end': '\x1b[1;5F' };

/** Split keys into runs herdr sends by name and raw sequences, in order. */
export function keyRuns(keys) {
  const runs = [];
  for (const k of keys) {
    const raw = RAW_KEYS[k.toLowerCase()];
    if (raw) runs.push({ raw });
    else if (runs.at(-1)?.keys) runs.at(-1).keys.push(k);
    else runs.push({ keys: [k] });
  }
  return runs;
}
