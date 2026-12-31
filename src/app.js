// Wires everything together and serves the web app + JSON API.

import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import ssh2 from 'ssh2';
import { DATA_DIR, Settings, WEB_DIR, damaged, deepMerge, ensureDir, leftBehind, paths } from './config.js';
import { checkSettings, loosens } from './settings-check.js';
import { noteRunning, noteStopped } from './backup.js';
import { Vault } from './vault.js';
import { Auth, sessionCookie } from './auth.js';
import { Heard } from './fleet/heard.js';
import { Fleet, LOCAL_ID } from './fleet/fleet.js';
import { Machine, statusOf } from './fleet/machine.js';
import { askNote, askTitle, choicesOf, planNote, shownAsk, spokenAsk } from './fleet/asks.js';
import { Attachments, IMAGE_TYPES, attachmentIds, withAttachments } from './attachments.js';
import { Usage } from './fleet/usage.js';
import { commitChanges, discardFile, readChanges, readCommit } from './fleet/changes.js';
import { Overlap } from './fleet/overlap.js';
import { Projects } from './fleet/projects.js';
import { Actions, isPlain } from './fleet/actions.js';
import { Worktrees, inside, worktreeNote } from './fleet/worktrees.js';
import { History, perDay } from './orchestrator/history.js';
import { asItIs, checkPlan, removeThread } from './orchestrator/tools.js';
import { mayInterrupt } from '../web/js/quiet.js';
import { headline } from '../web/js/headline.js';
import { auditOutcome, taskOutcome } from '../web/js/outcomes.js';
import { Schedules } from './schedules.js';
import { newKeyPair } from './fleet/keypair.js';
import { STILL_OPEN, addRemote, listRemotes, plainFolder, remoteKey, removeRemote, testRemote, testShell } from './fleet/remotes.js';
import { Tasks } from './orchestrator/tasks.js';
import { Orchestrator } from './orchestrator/orchestrator.js';
import { Gate, LOOK_MODELS } from './orchestrator/gate.js';
import { Land, waysOut } from './orchestrator/land.js';
import { Tidy, plannedThreads } from './orchestrator/tidy.js';
import { takeOver } from './orchestrator/takeover.js';
import { checkedReport, choicesFor, landReport } from './orchestrator/report.js';
import { AGENTS, sessionLabel } from './orchestrator/agents.js';
import { Memory } from './memory/memory.js';
import { Reflector } from './memory/reflect.js';
import { Notes } from './memory/notes.js';
import { Plans } from './orchestrator/plans.js';
import { Souffleur } from './souffleur/souffleur.js';
import { SouffleurStore } from './souffleur/store.js';
import { claudeEngine } from './souffleur/engine.js';
import { projectRoutes } from './fleet/routes.js';
import { souffleurRoutes } from './souffleur/routes.js';
import { KrokoService, KROKO_MODELS } from './voice/kroko.js';
import { ParakeetService } from './voice/parakeet.js';
import { TtsService } from './voice/tts.js';
import { VoicePipeline } from './voice/pipeline.js';
import { Presence } from './voice/presence.js';
import { Hub } from './hub.js';
import { Devices } from './devices.js';
import { Notifier } from './notify.js';
import { setupDesktop } from './desktop.js';
import { setupPhones } from './phone.js';
import { Router, SECURITY_HEADERS, clientOf, contentPolicy, hostAllowed, httpError, parseCookies, readJsonBody, requestUrl, sameOrigin, sendFile, sendJson, serveStatic } from './http/http.js';
import { certificateState, loadTls } from './tls.js';
import { randomToken } from './crypto.js';
import { logger } from './log.js';
import { LANGUAGES, setLanguage, tr } from '../web/js/i18n.js';

const log = logger('vicar');
export const VERSION = '0.2.0';

const LIMITS_MS = 5 * 60_000; // how often the usage limits are read while a page is open
const ON_ITS_WAY_MS = 10_000; // how long a new task may take to reach its agent
const MISSED_SHOWN = 10; // threads without a task that ended while Vicar was away

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;

const validZone = (zone) => {
  try {
    return Boolean(new Intl.DateTimeFormat('en-US', { timeZone: zone }));
  } catch {
    return false;
  }
};

/** `times`: how patient the check and the landing are, for tests. */
export async function createApp({ times = {}, desktopProgram } = {}) {
  ensureDir(DATA_DIR);
  const settings = new Settings();
  setLanguage(settings.get().language);
  settings.onChange((value) => setLanguage(value.language));
  const vault = new Vault();
  const auth = new Auth(vault);
  const fleet = new Fleet({ vault, heard: new Heard(paths.heard) });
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
  const projects = new Projects({ fleet, worktrees });
  fleet.projectOf = (machineId, cwd) => projects.of(machineId, cwd);
  memory.projectOf = (machineId, cwd) => (projects.sure(machineId, cwd) ? projects.of(machineId, cwd) : null);
  fleet.beforeWork = (machine, thread) => worktrees.restore(machine, thread.cwd);
  const actions = new Actions();
  const overlap = new Overlap({ fleet });
  const usage = new Usage({ fleet, projects });
  const attachments = new Attachments();
  // Where the orchestrator runs, Claude Code is signed in.
  const engine = claudeEngine({ machine: () => orchestrator.brain.machine(), model: () => settings.get().souffleur.model || 'sonnet' });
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
    obstacle: ({ run }) => {
      const { args = {} } = run;
      if (args.thread) {
        const s = fleet.sessions().find((x) => x.id === args.thread);
        if (s?.status === 'working' || s?.status === 'blocked') return tr('The last run is still working.');
        return s ? nearLimit({ kind: s.agent, machine: s.machineId }) : null;
      }
      if (run.do !== 'work') return null;
      return nearLimit({ kind: args.agent === 'default' ? '' : args.agent, machine: fleet.findMachine(args.machine)?.id });
    },
  });
  // From "the agent has finished" to a checked result, and on into the project.
  const look = claudeEngine({ machine: () => orchestrator.brain.machine(), model: () => LOOK_MODELS[settings.get().orchestrator.look] });
  const gate = new Gate({ fleet, tasks, worktrees, actions, settings, think: look, ...times });
  const land = new Land({ fleet, tasks, worktrees, actions, gate, ...times });
  const tidy = new Tidy({
    file: paths.tidy,
    fleet,
    settings,
    tasks,
    worktrees,
    gate,
    watched: (id) => hub.isWatched(id),
    planned: () => plannedThreads({ plans: plans.items, schedules: schedules.items, fleet }),
    wanted: (machineId, dir) => startsIn(machineId, dir),
    wait: times.tidy,
  });
  const orchestrator = new Orchestrator({ settings, fleet, tasks, memory, usage, attachments, souffleur, plans, notes, worktrees, actions, overlap, history, file: paths.transcript, audit: paths.audit, gate, land, tidy });
  tidy.audit = orchestrator.audit;
  takeOver({ tasks, plans, worktrees, orchestrator });
  // What waited in the time before threads was made for sessions that no longer exist.
  const left = [
    ...leftBehind(paths.plans, (p) => p && !p.run?.do).map((p) => (Array.isArray(p.argv) ? p.argv.join(' ') : p.command)),
    ...leftBehind(path.join(DATA_DIR, 'later.json')).map((p) => p?.text ?? p?.prompt),
  ].filter(Boolean);
  if (left.length) orchestrator.addEntry({ role: 'event', text: `${tr('Planned before this version of Vicar and dropped, since it was meant for sessions in herdr. Set up again what you still need:')}\n${left.map((t) => `· ${String(t).slice(0, 300)}`).join('\n')}` });
  if (history.fresh) {
    // The first start with it: what there still is from before.
    for (const t of tasks.items) history.task(t);
    for (const e of orchestrator.transcript) history.said(e);
  }
  const reflector = new Reflector({ memory, settings, think: engine });
  settings.onChange(() => reflector.schedule());
  const hub = new Hub({ fleet });
  const parakeet = new ParakeetService({ settings, needed: () => hub.present });
  const kroko = new KrokoService({ settings, secondPass: parakeet, needed: () => hub.present });
  const tts = new TtsService({ settings });
  settings.onChange(() => tts.ensureGermanVoice());
  tts.ensureGermanVoice();
  const voice = new VoicePipeline({ settings, orchestrator, kroko, tts, hub });
  // The speech models need several hundred MB: they are there only while someone is.
  const presence = new Presence({
    present: () => hub.present,
    load: () => {
      voice.preload();
      if (process.env.VICAR_SPEECH_MODELS !== 'off') warmSpeechInput();
    },
    unload: () => {
      kroko.release();
      parakeet.release();
      tts.release(() => hub.present);
    },
  });
  const devices = new Devices();
  // A new password makes every phone's seal of the vault key old (devices.js).
  vault.on('rekeyed', () => devices.forgetSeals());
  vault.on('locked', () => devices.sealed.clear());
  // Whoever is signed out or unpaired also loses the connections they have open.
  auth.on('revoked', () => hub.dropRevoked());
  devices.on('removed', (id) => {
    auth.endSessionsOf(id);
    hub.dropRevoked();
  });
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
    projects.learn([...sessions, ...memory.projects, ...schedules.items.map((s) => ({ machineId: s.machine || LOCAL_ID, cwd: s.cwd }))]).catch((err) => log.warn(err.message));
  });
  projects.on('change', () => {
    fleet.scheduleChange();
    hub.broadcast({ type: 'schedules', schedules: scheduleList() });
  });
  for (const ev of ['change', 'asked']) {
    projects.on(ev, () => {
      memory.joinProjects();
      memory.observeFleet(fleet.sessions());
    });
  }
  // Copies nobody needs any more go by themselves, if nothing is lost with that.
  /** Something planned starts in that copy of a project. */
  const startsIn = (machineId, dir) => [...schedules.items.map((s) => [s.machine || LOCAL_ID, s.cwd]), ...plans.items.map((p) => [fleet.findMachine(p.run?.args?.machine)?.id ?? LOCAL_ID, p.run?.args?.folder])].some(([id, cwd]) => id === machineId && inside(cwd, dir));
  worktrees.watch({ fleet, wanted: startsIn });
  for (const ev of ['transcript.add', 'transcript.delta', 'transcript.tool', 'transcript.done', 'transcript.ask', 'confirm.request', 'confirm.done']) {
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
  parakeet.on('status', () => hub.broadcast({ type: 'voice', voice: voiceStatus() }));
  parakeet.on('progress', (install) => hub.broadcast({ type: 'voice.second-install', install }));
  kroko.on('progress', (install) => hub.broadcast({ type: 'voice.install', install }));
  tts.on('status', () => hub.broadcast({ type: 'voice', voice: voiceStatus() }));
  tts.on('progress', (install) => hub.broadcast({ type: 'voice.tts-install', install }));

  /** `text`: a string, or a function for a text that is spoken in another language than shown. `said`: spoken in its place. */
  function notice(text, { speak = true, level = 'info', urgent = false, said = text } = {}) {
    hub.broadcast({ type: 'notice', text: typeof text === 'function' ? text() : text, level });
    if (speak && voice.maySpeakUp(urgent)) voice.speak(said);
  }

  // What agents do -> task ledger, notices, orchestrator reports.
  const lastNotice = new Map();
  /** True when this notice was given in the last 15 s; otherwise remembers it. */
  function noticedRecently(key) {
    if (Date.now() - (lastNotice.get(key) ?? 0) < 15000) return true;
    lastNotice.set(key, Date.now());
    return false;
  }
  usage.on('change', () => hub.broadcast({ type: 'usage', usage: usage.list() }));
  fleet.on('machine-online', () => usage.refresh({ refresh: false }));
  const limitsTimer = setInterval(() => hub.clients.size && usage.refresh({ refresh: false }), LIMITS_MS);
  limitsTimer.unref();
  fleet.on('agent-status', ({ session, to }) => {
    const { thread } = fleet.locate(session.id);
    if (thread?.turnTasks.length && (to === 'working' || to === 'blocked')) tasks.onStatus(thread.turnTasks, to);
  });

  const at = (session) => ({ label: sessionLabel(session), machine: session.machine, id: session.id });

  const reading = new Set(); // you had these open when their last turn ended

  /** A turn of an agent is over. What Vicar looks after is checked first and told about then; the rest at once. */
  fleet.on('ended', ({ session, state, reply, error, code, tasks: ids, source, more, plan = null }) => {
    // Its subagents still work in the background: it goes on by itself, and that is the end to tell about.
    if (more) hub.broadcast({ type: 'ended', session, state, code, task: null, more });
    // A plan is told about at once: it waits for you, whatever goes on besides.
    if (more && !plan) return;
    const { thread } = fleet.locate(session.id);
    const task = more ? (tasks.items.findLast((t) => thread?.turnTasks.includes(t.id)) ?? null) : tasks.ended(ids ?? [], state, reply || plan?.text);
    const mine = tasks.of(session.id);
    const looked = mine?.gate !== undefined && !more && state === 'done' && !plan;
    if (!more) hub.broadcast({ type: 'ended', session, state, code, task, ...(looked ? { quiet: true } : {}) });
    // You read along in its thread: nothing to report, unless the orchestrator gave it the task.
    const reads = !task && hub.isWatched(session.id);
    reading[reads ? 'add' : 'delete'](session.id);
    if (looked) {
      if (mine !== task && reply) tasks.setResult(mine.id, reply);
      return void gate.run(session.id);
    }
    if (!reads) phones.turnEnded(session, { state, error, plan, reply }, task);
    const n = settings.get().notifications;
    if (state === 'interrupted' || reads || !(n.announceDone || (plan && n.announceBlocked)) || (!task && noticedRecently(`${session.id}:${plan && !plan.asked ? plan.id : state}`))) return;
    const failed = state === 'error';
    const label = () => (plan?.asked && !failed && reply ? tr('{label} on {machine} answered about its plan, which still waits for your approval: {said}', { ...at(session), said: headline(reply) }) : plan && !failed ? tr('{label} on {machine} has a plan that waits for your approval.', at(session)) : failed ? tr('{label} on {machine} stopped: {error}', { ...at(session), error: error ?? '' }) : tr('{label} on {machine} is done.', at(session)));
    if (!task) {
      if (failed || plan || source !== 'restart') notice(label, { speak: Boolean(plan) || n.speakUntracked, level: failed ? 'warn' : 'info' });
      return;
    }
    const limit = code === 'limit' ? `\n\n${tr('Its account is at the usage limit until {time}.', { time: timeOf(thread?.limitedUntil) })}${thread?.autoContinue ? ` ${tr('It goes on by itself then.')}` : ''}` : '';
    // An answer about a plan is there to be read; the plan has its card and its note already.
    orchestrator.tell(`${label()}${limit}${plan ? `\n\n${(plan.asked && reply) || plan.text}` : ''}`, { spoken: label, urgent: Boolean(plan), ask: plan && !plan.asked && !failed ? planNote(session, plan) : null });
  });

  /** On your clock. */
  const timeOf = (ms) => new Date(ms ?? Date.now()).toLocaleString(LANGUAGES[settings.get().language]?.locale, { dateStyle: 'short', timeStyle: 'short', timeZone: settings.get().ui.zone || undefined });

  const tellResult = (session, task, text) => {
    phones.result(session, task, text);
    hub.broadcast({ type: 'result', session, title: 'Vicar', text: headline(text) });
  };

  // What the check found, and how far a result got into the project.
  gate.on('done', async ({ session, task }) => {
    const { thread } = fleet.locate(session);
    if (await land.byItself(session).catch((err) => log.warn(err.message))) return; // that tells how it went
    if (!thread || reading.has(session)) return;
    const text = checkedReport(task, thread);
    if (settings.get().notifications.announceDone) orchestrator.tell(text);
    tellResult(session, task, text);
  });
  for (const ev of ['landed', 'stopped']) {
    land.on(ev, ({ session, task }) => {
      const text = landReport(task, fleet.locate(session).thread);
      orchestrator.tell(text);
      tellResult(session, task, text);
    });
  }

  // Agents work on while Vicar is not connected, or not running: what ended meanwhile.
  async function tellMissed(m, t, ids) {
    const { items } = await m.call('thread.read', { thread: t.id, limit: 60 }).catch(() => ({ items: [] }));
    const reply = items.findLast((i) => i.type === 'text' && !i.hidden && i.text)?.text ?? '';
    const turn = items.findLast((i) => i.type === 'turn')?.turn ?? null;
    const open = items.find((i) => i.id === t.proposed?.id);
    const plan = open ? { id: open.id, text: open.text, asked: items.some((i) => i.type === 'user' && i.at > open.at) } : null; // you asked about it: then the answer counts
    m.emit('ended', { thread: t, state: t.lastState ?? 'done', reply: reply.slice(0, 4000), error: t.error, code: t.limitedUntil > Date.now() ? 'limit' : null, tasks: ids, source: null, turn, plan });
  }
  /** Tasks whose turn is over without a word of it. One made just now may be on its way: looked at again. */
  const telling = new Set(); // tasks that end with a thread that is being told about
  const again = new Map(); // machine id -> timer
  async function closeTasks(id) {
    const m = fleet.machines.get(id);
    if (m?.status !== 'online') return;
    for (const task of tasks.open(id)) {
      if (telling.has(task.id)) continue;
      if (Date.now() - task.createdAt < ON_ITS_WAY_MS) {
        clearTimeout(again.get(id));
        again.set(id, setTimeout(() => closeTasks(id), ON_ITS_WAY_MS).unref());
        continue;
      }
      const t = m.threads.get(task.sessionId.slice(m.id.length + 1));
      if (t?.turnTasks.includes(task.id) || t?.queue.some((q) => q.taskId === task.id)) continue;
      if (t) await tellMissed(m, t, [task.id]);
      else tasks.ended([task.id], 'interrupted');
    }
  }
  fleet.on('machine-online', async (id) => {
    const m = fleet.machines.get(id);
    // Reviewers of versions before the gate: Vicar's own, and nobody waits for them.
    for (const t of m?.all.values() ?? []) if (t.role === 'reviewer') m.call('thread.delete', { thread: t.id }).catch(() => {});
    const missed = (m?.takeMissed?.() ?? []).map((t) => {
      const sessionId = `${fleet.ownerOf(m, t).id}/${t.id}`;
      return { t, ids: tasks.items.filter((x) => x.sessionId === sessionId && ['sent', 'working', 'blocked'].includes(x.state) && !t.queue.some((q) => q.taskId === x.id)).map((x) => x.id) };
    });
    // Without a task only what you have not seen yourself, and not a whole list of it: the snapshot has them all.
    const plain = missed.filter(({ t, ids }) => !ids.length && t.unread).sort((a, b) => b.t.doneAt - a.t.doneAt).slice(0, MISSED_SHOWN);
    const now = missed.filter((x) => x.ids.length || plain.includes(x)).sort((a, b) => a.t.doneAt - b.t.doneAt);
    for (const { ids } of now) for (const x of ids) telling.add(x);
    closeTasks(id);
    for (const { t, ids } of now) {
      await tellMissed(m, t, ids);
      for (const x of ids) telling.delete(x);
    }
    land.resume(id);
    gate.catchUp(id);
  });

  /** An agent needs you. */
  fleet.on('ask', ({ session, item }) => {
    phones.look();
    const n = settings.get().notifications;
    const task = fleet.locate(session.id).thread?.turnTasks.length;
    if (!n.announceBlocked || (!task && hub.isWatched(session.id)) || noticedRecently(`${session.id}:${item.id}`)) return;
    const label = sessionLabel(session);
    // Spoken in fixed words: a command is for reading.
    const spoken = () => spokenAsk(label, item);
    if (!task) return notice(() => shownAsk(label, item), { level: 'warn', urgent: true, said: spoken });
    // One line: the page shows a card, and the agent finds the details in what is open (fleetText).
    orchestrator.tell(tr('{label} on {machine} asks: {title}', { ...at(session), title: askTitle(item) }), { spoken, urgent: true, ask: askNote(session, item) });
  });
  fleet.on('answered', ({ id, reply }) => orchestrator.askOver(id, reply));
  // Taken back, or the thread is gone. A machine that is away may still wait.
  fleet.on('change', () => {
    for (const { id, session } of orchestrator.openAsks()) {
      if (fleet.answering.has(id)) continue;
      const { machine, thread } = fleet.locate(session);
      if (machine?.status === 'online' && thread?.proposed?.id !== id && thread?.answers !== id && !thread?.asks.some((a) => a.id === id)) orchestrator.askOver(id);
    }
  });

  /** Start a thread as the page, or a schedule, describes it. Gives its id. */
  const startSession = (args) => orchestrator.runner.startForUser(args);

  /** Gives what became of the thread's copy of the project, if it had one. */
  async function closeSession(id, { keepCopy = false } = {}) {
    const { machine, thread } = findThread(id);
    return removeThread({ tasks, worktrees, gate }, { machine, thread, id, keepCopy });
  }

  /** Its usage limit is nearly used up, as last read: the rest is for you. */
  function nearLimit(s) {
    return usage.full(s.machine || LOCAL_ID, s.kind || settings.get().sessions.agent || 'claude') ? tr('Its usage limit is nearly used up.') : null;
  }

  overlap.on('change', (list) => hub.broadcast({ type: 'overlaps', overlaps: list }));
  overlap.on('new', ({ root, sessions: ids }) => {
    const names = fleet.sessions().filter((s) => ids.includes(s.id)).map((s) => sessionLabel(s));
    if (names.length < 2 || noticedRecently(`overlap:${root}:${ids}`)) return;
    notice(tr('{names} work in the same folder and may change the same files: {dir}', { names: names.join(', '), dir: root }), { speak: false, level: 'warn' });
  });
  plans.on('change', (list) => hub.broadcast({ type: 'plans', plans: list }));
  plans.on('trouble', ({ plan, text }) => {
    orchestrator.planTrouble(plan, text);
    notifier.send({ kind: 'tasks', keep: true, key: `p:${plan.id}`, title: tr('A plan did not work out'), body: `${text}\n${plan.what.slice(0, 120)}` });
  });
  // A planned reminder also reaches the phone, in quiet hours too: you picked the time.
  orchestrator.on('reminder', ({ plan, text }) => notifier.send({ asked: true, kind: 'tasks', key: `p:${plan.id}`, title: tr('Reminder'), body: text }));
  notes.on('change', () => hub.broadcast({ type: 'memory.changed' }));

  const schedules = new Schedules({
    file: paths.schedules,
    start: (s) => startSession(Object.fromEntries(Object.entries({ machine: s.machine, folder: s.cwd, agent: s.kind, model: s.model, effort: s.effort, title: s.name, prompt: s.prompt }).filter(([, v]) => v))),
    status: (id) => fleet.sessions().find((x) => x.id === id)?.status ?? null,
    close: closeSession,
    obstacle: nearLimit,
  });
  const scheduleList = () => schedules.list().map((s) => ({ ...s, project: projects.of(s.machine || LOCAL_ID, s.cwd) }));
  schedules.on('change', () => hub.broadcast({ type: 'schedules', schedules: scheduleList() }));
  schedules.on('trouble', ({ schedule, state, text, paused }) => {
    const title = state === 'failed' ? tr('A scheduled task failed') : tr('A scheduled task was skipped');
    const body = [text, paused ? tr('It is paused now, after three failures in a row.') : '', schedule.prompt.slice(0, 120)].filter(Boolean).join('\n');
    notice(`${title}: ${body}`, { speak: false, level: 'warn' });
    notifier.send({ kind: 'tasks', keep: true, key: `p:${schedule.id}`, title, body });
  });

  // --- WebSocket messages ----------------------------------------------------

  hub.on('open', (client) => {
    client.send({ type: 'hello', version: VERSION });
    // Changes since the page loaded its state would not be sent again.
    client.send({ type: 'fleet', ...fleetState(fleet.sessions()) });
    presence.arrived();
  });
  hub.on('close', (client) => {
    voice.dropClient(client);
    presence.left();
  });
  hub.on('audio', (client, data) => voice.feed(client, data));
  hub.on('message', (client, msg) => {
    switch (msg.type) {
      case 'say':
        voice.silence();
        orchestrator.say(String(msg.text ?? ''), { source: 'text' });
        break;
      case 'seen': { // this thread is on a screen
        const { machine, thread } = fleet.locate(msg.id);
        if (machine && thread?.unread) machine.call('thread.seen', { thread: thread.id }).catch(() => {});
        break;
      }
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

  /** Load the recognizer, and with it the second pass (its model is fetched once). */
  function warmSpeechInput() {
    kroko.warm();
    if (process.env.VICAR_SPEECH_MODELS === 'off') return;
    if (kroko.status().installed) parakeet.ensureInstalled();
    parakeet.warm();
  }

  function voiceStatus() {
    return { stt: { ...kroko.status(), second: parakeet.status() }, tts: tts.status() };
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

  /** Can Vicar sign in there, and does its app run? */
  async function testMachine(def) {
    const probe = new Machine({ ...def, id: `test-${randomToken(4)}` }, { resolveKey: (n) => vault.getKey(n) });
    try {
      await probe.connect();
      return { ok: true, version: probe.info.version, threads: probe.all.size, hostKey: probe.seenHostKey ?? null };
    } catch (err) {
      // The way there works; the app can be installed from the page.
      if (err.code === 'NO_HOST') return { ok: true, missing: true, hostKey: probe.transport?.seenHostKey ?? null };
      return { ok: false, error: err.message, code: err.code ?? null, fingerprint: err.fingerprint ?? null };
    } finally {
      probe.teardown();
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
      usage: usage.list(),
      schedules: scheduleList(),
      plans: plans.list(),
      overlaps: overlap.list(),
      transcript: orchestrator.transcript.slice(-80),
      orchestrator: orchestrator.publicState(),
      souffleur: souffleur.publicState(),
      voice: voiceStatus(),
      certificate: certificateState(tlsCert),
      vicarKey: vault.unlocked ? (vault.getKey('default')?.publicKey ?? null) : null,
      agents: AGENTS,
      hasSshAgent: Boolean(process.env.SSH_AUTH_SOCK),
      devices: phones.deviceList(),
      damaged,
    };
  }

  function findThread(id) {
    const { machine, thread } = fleet.locate(id);
    if (!machine) throw httpError(409, tr('That machine is not connected.'));
    if (!thread) throw httpError(404, tr('This thread is gone.'));
    return { machine, thread };
  }

  // --- routes -----------------------------------------------------------------

  const r = new Router();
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

  const phones = setupPhones({ r, passwordFirst, devices, notifier, auth, fleet, orchestrator, hub, tls: () => tlsCert, vault, tasks });
  setupDesktop({ r, auth, devices, vault, program: desktopProgram });

  // You have read which files were damaged at the start.
  r.on('POST', '/api/damaged/seen', () => {
    damaged.length = 0;
    return { ok: true };
  });

  // Before signing in only what the page needs to show the right form.
  r.on('GET', '/api/status', (ctx) => ({ setup: auth.isSetUp(), authenticated: ctx.authed, language: settings.get().language, ...(ctx.authed ? { unlocked: vault.unlocked, version: VERSION, desktop: Boolean(ctx.desktop) } : {}) }), { auth: false });

  /** What reaches other machines: a lost phone, or a desktop app that stays signed in, is not enough to change it. */
  const notByPhoneAlone = (fn) => (ctx) => {
    if (ctx.device || ctx.desktop) passwordFirst(ctx);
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

  // Everyone out: every browser and desktop app, and the phones too if you say so.
  // The desktop app this comes from gets a new entry (web/js/desktop.js). What
  // comes out here is a sign-in like one with the password, bound to no PC in
  // the list, so an app that signed in by its token has to give the password.
  r.on('POST', '/api/logout-everywhere', (ctx) => {
    if (ctx.desktop) passwordFirst(ctx);
    if (ctx.body.phones === true) devices.removeAll();
    else devices.removeDesktops();
    auth.signOutAll();
    if (!ctx.device) ctx.setSession(auth.createSession());
    return { ok: true };
  });

  // Until the password is typed again, nothing opens the vault, no phone either.
  r.on('POST', '/api/lock', (ctx) => {
    vault.lock();
    devices.removeDesktops();
    devices.forgetSeals();
    auth.signOutAll();
    ctx.clearSession();
    return { ok: true };
  });

  r.on('POST', '/api/logout', (ctx) => {
    auth.logout(ctx.token);
    // Signing out in the desktop app means it: its token goes as well.
    if (ctx.desktop) devices.remove(ctx.desktop.id);
    ctx.clearSession();
    return { ok: true };
  });

  r.on('GET', '/api/bootstrap', (ctx) => {
    // The clock the orchestrator plans by is yours, not the server's.
    const zone = ctx.query.get('zone');
    if (zone && zone !== settings.get().ui.zone && validZone(zone)) settings.update({ ui: { zone } });
    return bootstrap();
  });

  /** Your answer to a question of an agent, from wherever you give it. */
  const answerThread = ({ machine, thread }, session, ask, reply) => {
    tasks.renew(session);
    return fleet.answer(ask, reply, () => machine.call('thread.answer', { thread: thread.id, ask, reply }));
  };

  // The phone's notification buttons: one of the choices of what is asked (0-based).
  r.on('POST', '/api/questions/answer', async (ctx) => {
    const { session, option, id } = ctx.body ?? {};
    const closed = () => httpError(409, tr('This question is no longer open.'));
    if (session === 'ultra') throw closed(); // from a notification of an earlier version
    if (session === 'result') {
      const [taskId, seen] = String(id ?? '').split(':');
      const task = tasks.items.find((t) => t.id === taskId);
      const { thread } = task ? fleet.locate(task.sessionId) : {};
      const choice = thread && tasks.of(task.sessionId) === task && String(task.gate?.at) === seen ? choicesFor(task, thread)[option] : null;
      if (!choice) throw closed();
      if (choice.fix) await gate.fix(task.sessionId);
      else await land.start(task.sessionId, choice.to);
      return { ok: true, answered: choice.label };
    }
    if (session === 'orchestrator') {
      if (!orchestrator.answerQuestion(id, option)) throw closed();
      return { ok: true };
    }
    if (typeof session !== 'string' || !Number.isInteger(option)) throw httpError(400, 'session and option are required');
    const found = findThread(session);
    const item = found.thread.asks.find((a) => a.id === id);
    const choice = item && choicesOf(item)[option];
    if (!choice) throw closed();
    await answerThread(found, session, id, choice.reply);
    return { ok: true, answered: choice.label };
  });

  // What was used, and the limits of the accounts.
  r.on('GET', '/api/usage', async (ctx) => {
    const days = Math.min(Math.max(Number(ctx.query.get('days')) || 30, 1), 3660);
    const offset = Number(ctx.query.get('offset')) || 0;
    return { rows: await usage.stats({ since: Date.now() - days * 86_400_000, offset }), limits: usage.list() };
  });
  // `auto`: a page that opens, not somebody who asked for it; what was just read is good enough then.
  r.on('POST', '/api/usage/limits', async (ctx) => ({ limits: await usage.refresh({ refresh: !ctx.body?.auto }) }));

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
    if (loosens(clean, settings.get())) passwordFirst(ctx);
    const next = settings.update(clean);
    if (clean.voice?.stt) {
      kroko.stop();
      if (!parakeet.active) parakeet.unload();
      warmSpeechInput();
    }
    // Free what is no longer used (another precision, engine or language) and
    // load what now is.
    if (clean.voice?.tts?.dtype || clean.voice?.tts?.engine || spoken !== undefined || clean.language) tts.unload();
    if (hub.present && (clean.voice?.tts || clean.language)) voice.preload();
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
  // Put Vicar's app there, or its current version. What it does goes out over the socket.
  r.on('POST', '/api/machines/:id/install', notByPhoneAlone((ctx) => {
    const machine = fleet.get(ctx.params.id);
    if (!machine?.install) throw httpError(404, tr('Unknown machine.'));
    if (installing.has(machine.id)) throw httpError(409, tr('It is being installed already.'));
    installing.add(machine.id);
    const say = (more) => hub.broadcast({ type: 'machine.install', machine: machine.id, ...more });
    machine
      .install((step) => say({ step }))
      .then(() => say({ done: true }), (err) => say({ error: err.message }))
      .finally(() => installing.delete(machine.id));
    return { ok: true };
  }));
  const installing = new Set();
  const onMachine = async (id, fn) => {
    const machine = fleet.get(id);
    if (machine?.status !== 'online') throw httpError(409, tr('That machine is not connected.'));
    return fn(machine);
  };
  // The agents there: installed, signed in, models, permission modes.
  r.on('GET', '/api/machines/:id/agents', async (ctx) => ({ agents: await onMachine(ctx.params.id, (m) => m.agents({ refresh: ctx.query.get('refresh') === '1' })) }));
  r.on('GET', '/api/machines/:id/folders', (ctx) => onMachine(ctx.params.id, async (m) => {
    try {
      return await m.call('folders.list', { dir: ctx.query.get('dir') || '~' });
    } catch (err) {
      throw httpError(400, err.message);
    }
  }));
  // Conversations with the agents there from outside of Vicar, and going on with one here.
  r.on('GET', '/api/machines/:id/past', async (ctx) => {
    const machineId = ctx.params.id;
    const items = (await onMachine(machineId, (m) => m.call('past.list'))).slice(0, 300);
    await projects.learn(items.map((s) => ({ machineId, cwd: s.cwd })));
    return { items: items.map((s) => ({ ...s, project: projects.of(machineId, s.cwd) })) };
  });
  r.on('POST', '/api/machines/:id/past', async (ctx) => {
    const { mode, continueAfterLimit } = settings.get().sessions;
    const { agent, session } = texts(ctx.body, ['agent', 'session']);
    const t = await onMachine(ctx.params.id, (m) => m.call('thread.adopt', { agent, session, mode: mode || 'auto', autoContinue: Boolean(continueAfterLimit) }).catch((err) => Promise.reject(httpError(409, err.message))));
    return { thread: `${ctx.params.id}/${t.id}` };
  });
  r.on('POST', '/api/machines/test', async (ctx) => {
    const existing = ctx.body.id ? vault.getMachine(ctx.body.id) : null;
    const def = machineFromBody(ctx.body, existing);
    return testMachine(def);
  });
  // Machines whose agents run here (fleet/remotes.js).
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
    const open = fleet.get(id)?.threads.size ?? 0;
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
  r.on('POST', '/api/password', async (ctx) => {
    const token = await auth.changePassword(ctx.body.current, ctx.body.next, ctx.ip);
    if (ctx.body.phones === true) devices.removeAll();
    else devices.removeDesktops();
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

  // A task for when an agent, or the step before, is done.
  r.on('POST', '/api/plans', (ctx) => {
    const b = ctx.body;
    for (const k of ['done', 'after', 'thread', 'machine', 'cwd', 'agent', 'title', 'model', 'effort', 'prompt']) if (b[k] !== undefined && typeof b[k] !== 'string') throw httpError(400, `${k} must be text`);
    const prompt = b.prompt?.trim();
    if (!prompt) throw httpError(400, tr('Say what the agent should do.'));
    if (!b.thread && !/^[/~]/.test(b.cwd ?? '')) throw httpError(400, tr('Give the folder as a full path, or starting with ~.'));
    const run = b.thread
      ? { do: 'work', args: { thread: b.thread, prompt, anyway: true } }
      : { do: 'work', args: { agent: b.agent || 'default', folder: b.cwd.trim(), prompt, machine: b.machine, title: b.title, model: b.model, effort: b.effort, here: b.worktree !== true } };
    try {
      const { run: _run, ...plan } = plans.add(checkPlan({ ...(b.after ? { after: b.after } : { done: b.done ?? '' }), run }, { plans, fleet }));
      return { plan };
    } catch (err) {
      throw httpError(400, err.message);
    }
  });
  // What was done and said (orchestrator/history.js), and what the orchestrator ran (audit.js).
  const page = (ctx) => ({ query: String(ctx.query.get('q') ?? '').slice(0, 200), before: Number(ctx.query.get('before')) || undefined, since: Number(ctx.query.get('since')) || undefined, outcome: ctx.query.get('outcome') || null });
  const kept = (ctx) => (ctx.query.get('type') === 'talk' ? 'talk' : 'task');
  r.on('GET', '/api/history', async (ctx) => {
    const found = history.find({ ...page(ctx), type: kept(ctx) });
    const at = (t) => fleet.findMachine(t.machine)?.id ?? null;
    await projects.learn(found.items.filter((t) => t.cwd).map((t) => ({ machineId: at(t), cwd: t.cwd })));
    return { ...found, items: found.items.map((t) => (t.cwd ? { ...t, project: projects.of(at(t), t.cwd) } : t)) };
  });
  r.on('GET', '/api/history/days', (ctx) => {
    const all = { ...page(ctx), limit: Infinity };
    const zone = String(ctx.query.get('zone') ?? '');
    if (ctx.query.get('type') === 'audit') return { days: perDay(orchestrator.audit.find(all).items, zone, auditOutcome) };
    const type = kept(ctx);
    return { days: perDay(history.find({ ...all, type }).items, zone, type === 'talk' ? () => 'done' : taskOutcome) };
  });
  r.on('DELETE', '/api/history', notByPhoneAlone(() => {
    history.clear();
    return { ok: true };
  }));
  r.on('GET', '/api/audit', (ctx) => orchestrator.audit.find(page(ctx)));

  // What the orchestrator planned (automate).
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

  // --- threads -----------------------------------------------------------------

  /** A route for one thread: what its machine refuses is the page's answer. */
  const threadCall = (fn) => async (ctx) => {
    const found = findThread(ctx.params.id);
    try {
      return (await fn({ ...found, body: ctx.body ?? {}, ctx })) ?? { ok: true };
    } catch (err) {
      throw err.status ? err : Object.assign(httpError(409, err.message), { code: err.code });
    }
  };
  const texts = (b, keys) => Object.fromEntries(keys.filter((k) => b[k] !== undefined).map((k) => {
    if (typeof b[k] !== 'string') throw httpError(400, `${k} must be text`);
    return [k, b[k]];
  }));

  r.on('POST', '/api/threads', async (ctx) => {
    const b = ctx.body ?? {};
    const { cwd = '', text = '', ...rest } = texts(b, ['machine', 'cwd', 'agent', 'title', 'model', 'effort', 'mode', 'text']);
    if (!/^[/~]/.test(cwd)) throw httpError(400, tr('Give the folder as a full path, or starting with ~.'));
    const files = attachmentIds(b.attachments);
    if (!text.trim() && !files.length) throw httpError(400, tr('Empty message.'));
    const args = Object.fromEntries(Object.entries({ ...rest, folder: cwd.trim(), prompt: text.trim() ? text : tr('See the attached files.'), plan: b.plan === true, worktree: b.worktree === true, attachments: files }).filter(([, v]) => v && v.length !== 0));
    try {
      return { thread: await startSession(args) };
    } catch (err) {
      throw httpError(400, err.message);
    }
  });
  r.on('PUT', '/api/threads/:id', threadCall(({ machine, thread, body }) => {
    const patch = texts(body, ['title', 'model', 'effort', 'mode']);
    for (const k of ['plan', 'settled', 'autoContinue']) if (typeof body[k] === 'boolean') patch[k] = body[k];
    return machine.call('thread.update', { ...patch, thread: thread.id });
  }));
  r.on('DELETE', '/api/threads/:id', async (ctx) => {
    findThread(ctx.params.id);
    return { ok: true, note: worktreeNote(await closeSession(ctx.params.id, { keepCopy: ctx.query.get('keep') === '1' })) };
  });
  r.on('GET', '/api/threads/:id/items', threadCall(({ machine, thread, ctx }) => machine.call('thread.read', { thread: thread.id, parent: ctx.query.get('parent') || null, before: ctx.query.get('before') || null, limit: 200 })));
  r.on('POST', '/api/threads/:id/send', threadCall(async ({ machine, thread, body, ctx }) => {
    const ids = attachmentIds(body.attachments);
    const said = String(body.text ?? '');
    if (!said.trim() && !ids.length) throw httpError(400, tr('Empty message.'));
    tasks.renew(ctx.params.id);
    gate.stop(ctx.params.id);
    await worktrees.restore(machine, thread.cwd);
    const placed = ids.length ? await attachments.deliver(ids, { machine, dir: thread.cwd }) : [];
    const text = placed.length ? withAttachments(said, placed) : said;
    return machine.call('thread.send', { thread: thread.id, text, show: said, files: placed.map(({ id, name, type }) => ({ id, name, type })), steer: body.steer === true, source: 'user' });
  }));
  r.on('POST', '/api/threads/:id/answer', threadCall(({ machine, thread, body, ctx }) => answerThread({ machine, thread }, ctx.params.id, String(body.ask ?? ''), body.reply)));
  r.on('POST', '/api/threads/:id/implement', threadCall(async ({ machine, thread, body, ctx }) => {
    if (body.fresh !== true) tasks.renew(ctx.params.id);
    const item = String(body.item ?? '');
    const made = await fleet.answer(item, { decision: 'implement' }, () => machine.call('thread.implement', { thread: thread.id, item, fresh: body.fresh === true }));
    return { thread: body.fresh === true ? `${machine.id}/${made.id}` : null };
  }));
  for (const [route, method] of Object.entries({ interrupt: 'thread.interrupt', compact: 'thread.compact' })) {
    r.on('POST', `/api/threads/:id/${route}`, threadCall(async ({ machine, thread }) => ({ ok: true, done: await machine.call(method, { thread: thread.id }) })));
  }

  // --- its result ---------------------------------------------------------------

  /** The task the check belongs to; for a thread of yours there is none before you want one. */
  const lookAfter = async (id, machine, thread) => {
    if (tasks.of(id)?.gate !== undefined) return;
    const as = await asItIs({ worktrees }, machine, thread.cwd); // so that later turns can say whether files changed
    if (tasks.of(id)?.gate !== undefined) return;
    const s = fleet.sessions().find((x) => x.id === id);
    tasks.create({ sessionId: id, sessionLabel: s ? sessionLabel(s) : id, text: thread.title ?? '', gate: null, state: 'done', ...as });
  };
  // Checks and the look, now. It answers at once; the page sees the steps in the task.
  r.on('POST', '/api/threads/:id/check', threadCall(async ({ machine, thread, ctx }) => {
    if (thread.status !== 'idle') throw new Error(tr('It is still at work.'));
    if (tasks.of(ctx.params.id)?.land?.step) throw new Error(tr('It is just being brought in.'));
    await lookAfter(ctx.params.id, machine, thread);
    gate.run(ctx.params.id, { asked: true });
  }));
  r.on('POST', '/api/threads/:id/fix', threadCall(({ ctx }) => gate.fix(ctx.params.id).then(() => null)));
  // `commits` and `command`: what the card showed you and you said yes to.
  r.on('POST', '/api/threads/:id/land', threadCall(({ body, ctx }) => land.start(ctx.params.id, body.to, { ...texts(body, ['commits', 'command']) }).then(() => null)));
  // The commands the check needs, as you were shown them. Null: no, and never ask again for this project.
  r.on('POST', '/api/threads/:id/checks', threadCall(({ machine, body, ctx }) => {
    const { ask } = tasks.of(ctx.params.id)?.gate ?? {};
    const { commands } = body;
    if (commands !== null && !(Array.isArray(commands) && commands.length && commands.every(isPlain))) throw httpError(400, 'commands is a list of texts, or null');
    if (!ask || (commands && !ask.suggested && !commands.every((c) => ask.commands.includes(c)))) throw new Error(tr('The project’s commands changed meanwhile. Look at them again.'));
    actions.allowChecks(machine, ask.project, commands, { suggested: ask.suggested });
    gate.run(ctx.params.id, { asked: !commands });
  }));
  // How far finished work of this project goes by itself: the one thing that lets Vicar act without you.
  r.on('POST', '/api/threads/:id/always', threadCall(async ({ machine, thread, body, ctx }) => {
    const copy = worktrees.of(machine.id, thread.cwd);
    if (!copy) throw new Error(tr('There is no checked result here that could go into the project.'));
    if (body.to !== null) {
      const { to } = await waysOut(machine, copy.root, actions);
      if (!to.includes(body.to)) throw httpError(400, `to: ${to.join(' | ')} | null`);
      passwordFirst(ctx);
    }
    actions.remember(machine.id, copy.root, { always: body.to ?? undefined });
    const task = tasks.of(ctx.params.id);
    if (task?.gate?.at) tasks.set(task.id, { gate: { ...task.gate, always: body.to } });
  }));
  r.on('POST', '/api/threads/:id/stop-agent', threadCall(async ({ machine, thread, body }) => void (await machine.call('thread.stopAgent', { thread: thread.id, item: String(body.item ?? '') }))));
  // A message that waits: send it now, or take it off (its text goes back into the box).
  r.on('POST', '/api/threads/:id/queue/:message', threadCall(async ({ machine, thread, ctx }) => void (await machine.call('thread.sendQueued', { thread: thread.id, id: ctx.params.message }))));
  r.on('DELETE', '/api/threads/:id/queue/:message', threadCall(async ({ machine, thread, ctx }) => {
    const waiting = thread.queue.find((q) => q.id === ctx.params.message);
    if (!(await machine.call('thread.unqueue', { thread: thread.id, id: ctx.params.message }))) throw httpError(409, tr('That message was already sent.'));
    if (waiting?.taskId) tasks.dismiss(waiting.taskId);
    return { text: waiting?.show ?? waiting?.text ?? '' };
  }));
  // What one turn changed.
  r.on('GET', '/api/threads/:id/diff', threadCall(({ machine, thread, ctx }) => machine.call('thread.diff', { thread: thread.id, item: ctx.query.get('item') ?? '', file: ctx.query.get('file') || undefined })));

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
  r.on('GET', '/api/threads/:id/changes', threadCall(({ machine, thread, ctx }) => {
    const commit = ctx.query.get('commit');
    if (commit !== null && !/^[0-9a-f]{4,64}$/.test(commit)) throw httpError(400, 'Not a commit.');
    return commit ? readCommit(machine, thread.cwd, commit) : readChanges(machine, thread.cwd);
  }));
  // `seen` says which state you were shown: another one is not touched.
  const changesCall = (fn) => threadCall(({ machine, thread, body }) => {
    if (typeof body.seen !== 'string') throw httpError(400, 'seen is required');
    return fn(machine, thread.cwd, body);
  });
  r.on('POST', '/api/threads/:id/changes/commit', changesCall(commitChanges));
  r.on('POST', '/api/threads/:id/changes/discard', changesCall(discardFile));
  // The copy of the project it works in: what deleting the thread would do with it.
  r.on('GET', '/api/threads/:id/worktree', threadCall(async ({ machine, thread }) => {
    const copy = thread.copy && worktrees.of(machine.id, thread.copy.path);
    const now = copy && (await worktrees.look(machine, copy).catch(() => ({ dirty: true, commits: 0 })));
    return { worktree: now ? { path: copy.path, branch: copy.branch, dirty: now.dirty, commits: now.commits } : null };
  }));

  projectRoutes(r, { threadCall, onMachine, actions, worktrees, engine });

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
    const res = memory.add({ kind: b.kind, text: b.text, title: b.title, when: b.when, steps: b.steps, full: b.full, actor: 'user' });
    if (res.error) throw httpError(400, res.error);
    return res.item;
  });
  r.on('PUT', '/api/memory/:id', (ctx) => {
    const allowed = ['text', 'title', 'when', 'steps', 'status', 'pinned', 'full', 'kind'];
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
  // The larger model for the second pass.
  r.on('POST', '/api/voice/stt/second', () => {
    parakeet.installModel().catch(() => {}); // progress and errors go out over the socket
    return { ok: true, voice: voiceStatus() };
  });
  r.on('DELETE', '/api/voice/stt/second', () => {
    try {
      parakeet.remove();
    } catch (err) {
      throw httpError(409, err.message);
    }
    return { ok: true, voice: voiceStatus() };
  });
  // The German voice: the model of the voice picked.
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
    const { token, bearer, device, desktop, authed } = identify(req);
    const ctx = {
      req,
      res,
      token,
      device,
      desktop,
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
      if (req.method !== 'GET' && !route.rawBody) {
        ctx.body = await readJsonBody(req);
        // A body can take its time, and the access may be gone by now.
        Object.assign(ctx, identify(req));
        if (route.auth && !ctx.authed) throw httpError(401, tr('Sign in first.'));
      }
      const out = await route.handler(ctx);
      if (!ctx.raw) sendJson(res, 200, out ?? { ok: true });
    } catch (err) {
      const status = err.status ?? 500;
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
    const signedIn = auth.validate(token);
    // The desktop app this session belongs to, if it is one's.
    const desktop = signedIn ? devices.get(auth.deviceOf(token)) : null;
    return { token, bearer, device, desktop, authed: signedIn || Boolean(device) };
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
    fleet.start();
    orchestrator.start();
    schedules.begin();
    plans.begin();
    tidy.begin((gone) => orchestrator.addEntry({ role: 'event', text: tr('Tidied up: {n} finished sessions deleted that nothing had happened in for a while ({titles}).', { n: gone.length, titles: gone.map((t) => t.slice(0, 60)).join(', ') }) }), times.tidy);
    await new Promise((resolve, reject) => server.once('error', reject).listen(port, host, resolve));
    const proto = useTls ? 'https' : 'http';
    log.info(`Vicar ${VERSION} listening on ${proto}://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    if (!auth.isSetUp()) console.log(`\nFirst start: open the page and create your Vicar password.\nSetup code: ${auth.setupCode()}\n`); // whatever the log level is
    return { server, proto, port };
  }

  async function shutdown() {
    overlap.stop();
    gate.stopAll();
    land.stop();
    tidy.stop();
    schedules.stop();
    worktrees.stop();
    plans.stop();
    clearInterval(limitsTimer);
    reflector.stop();
    notifier.closeAll();
    hub.closeAll();
    presence.stop();
    orchestrator.stop();
    kroko.stop();
    parakeet.unload();
    tts.unload();
    fleet.stopAll();
    vault.lock();
    noteStopped();
  }

  return { listen, shutdown };
}
