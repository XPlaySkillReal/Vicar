// The first start after Ultra, the orchestrator before this one: what its list
// of jobs (data/jobs.json) still holds becomes ordinary tasks and messages.
// The gate and the landing then go on from there. Nothing is deleted, stopped,
// merged, pushed or deployed here, and an open question is never taken for a yes.
//
// Cut off in the middle it does the same again: every entry it makes has a
// fixed id. When all is saved the file is renamed, and never read again.

import fs from 'node:fs';
import { paths, readKept } from '../config.js';
import { tr } from '../../web/js/i18n.js';
import { logger } from '../log.js';

const log = logger('takeover');
const OLD = 'jobs.old.json';
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isThread = (v) => typeof v === 'string' && v.includes('/');
const threadOf = (item) => [item.thread, item.handing?.thread].find(isThread) ?? null;
const list = (v) => (Array.isArray(v) ? v.filter(isObject) : []);
const bullets = (texts) => texts.filter(Boolean).map((t) => `- ${String(t).trim().replace(/\n/g, '\n  ')}`).join('\n');

/** Gives how many jobs were taken over, or null when there was nothing to do. */
export function takeOver({ file = paths.jobs, tasks, plans, worktrees, orchestrator }) {
  const { transcript } = orchestrator;
  const say = (id, title, texts) => {
    const key = `e_takeover_${id}`;
    if (!texts.some(Boolean) || transcript.some((e) => e.id === key)) return;
    orchestrator.addEntry({ id: key, role: 'assistant', tools: [], state: 'done', text: `${title}\n\n${bullets(texts)}` });
  };

  // What the orchestrator planned without asking you.
  const unasked = plans.items.filter((p) => p.follow);
  say(`plans_${unasked[0]?.id}`, tr('Vicar works in a new way since this update. These plans were made without asking you, and were taken off:'), unasked.map((p) => `${tr(p.command)}: ${p.what}`));
  for (const p of unasked) plans.remove(p.id);

  if (!fs.existsSync(file)) return null;
  const saved = readKept(file, {}, isObject);
  if (!fs.existsSync(file)) return null; // damaged, and put aside with a word to you
  const jobs = list(saved.jobs);
  for (const job of jobs.filter((j) => !j.over)) {
    try {
      takeJob(job, { tasks, worktrees, say });
    } catch (err) {
      log.warn(`${job.id}: ${err.message}`);
      say(job.id, tr('A job from before this update could not be taken over: “{title}”. Its sessions are still there.', { title: job.title ?? job.id }), [job.goal || job.id]);
    }
  }

  // Merged, but held back from going out: the next push would take it along.
  const back = new Map();
  for (const j of [...list(saved.back), ...jobs]) {
    if (!isObject(j.merged) || j.merged.live || (j.pushed && !j.hold?.deploy) || j.deployed) continue;
    const root = j.merged.root ?? j.cwd;
    back.set(root, [...(back.get(root) ?? []), j.title]);
  }
  for (const [root, titles] of back) say(`back_${root}`, tr('Merged before this update, but not pushed or deployed: {folder}', { folder: root }), titles);

  orchestrator.saveTranscript();
  fs.renameSync(file, file.replace(/[^/\\]*$/, OLD));
  log.info(`took over ${jobs.length} jobs`);
  return jobs.length;
}

function takeJob(job, { tasks, worktrees, say }) {
  const items = list(job.items).filter((i) => i.state !== 'stopped');
  const begun = items.filter(threadOf);
  const waiting = items.filter((i) => !begun.includes(i));
  say(`${job.id}_open`, tr('Not started before this update, in {folder}. Say so if you still want it:', { folder: job.cwd }), waiting.map((i) => (i.kind === 'work' || !i.kind ? i.prompt || i.title : `${i.title}: ${i.prompt ?? ''}`)));
  const asked = list(job.needs).filter((n) => ['ask', 'tool'].includes(n.kind));
  say(`${job.id}_ask`, tr('“{title}” had a question open when this update came:', { title: job.title }), asked.map((n) => [n.title, n.detail].filter(Boolean).join('\n')));

  // Of parts that build on each other the last one holds them all.
  const last = begun.filter((i) => !begun.some((x) => x.after === i.id || x.merges?.includes(i.id)));
  for (const item of last) {
    const session = threadOf(item);
    const copy = worktrees.of(job.machineId, item.cwd ?? job.cwd);
    const known = tasks.of(session);
    const task = known ?? tasks.create({ id: `t_${job.id}_${item.id}`, sessionId: session, sessionLabel: item.title ?? job.title, text: String(item.prompt ?? job.goal ?? ''), state: 'done' });
    tasks.set(task.id, { gate: gateOf(item, copy), ...(item.state === 'gave_up' ? { sent: true } : {}), ...landOf(job, session) });
  }
  if (job.deploy?.kind === 'pipeline') say(`${job.id}_pipeline`, tr('The push of “{title}” set off a deployment. How it ended is not looked at any more:', { title: job.title }), [[job.deploy.files].flat().join(', ')]);
}

/** What was found about a part, or null: then the gate looks at it. */
function gateOf({ state, evidence: e }, copy) {
  if (!isObject(e) || !e.stamp?.head || !['passed', 'gave_up'].includes(state)) return null;
  const found = list(e.findings).map((f) => String(f.text ?? '')).filter(Boolean);
  return {
    at: e.at ?? Date.now(),
    taken: true,
    own: Boolean(copy),
    ...(copy?.from ? { into: copy.from, to: ['merge'] } : {}),
    head: e.stamp.head,
    tree: e.stamp.tree,
    files: e.files ?? 1,
    // Those that failed are among the findings, with their output.
    checks: list(e.checks).filter((c) => c.ok).map(({ name, ok, flaky }) => ({ name, ok, ...(flaky ? { flaky } : {}) })),
    look: found.length ? found : 'clean',
  };
}

/** How far the job got into the project. A command that runs right now is followed from its thread (land.js `resume`), never started again. */
function landOf({ merged, pushed, deploy, machineId }, session) {
  if (!isObject(merged) || !merged.commit) return {};
  const land = { merged: { into: merged.into, commit: merged.commit }, ...(pushed ? { pushed } : {}), at: merged.at ?? Date.now() };
  const merges = [{ commit: merged.commit, head: merged.head, since: merged.since ?? merged.before }];
  if (deploy?.kind === 'pipeline') return { merges, land: { ...land, deploys: [deploy.files].flat().filter(Boolean) } };
  if (deploy?.kind !== 'command' || `${machineId}/${deploy.thread}` !== session) return { merges, land };
  if (deploy.state === 'done') return { merges, land: { ...land, deployed: true } };
  if (deploy.state === 'unknown') return { merges, land: { ...land, deployed: 'unknown' } };
  if (deploy.state === 'failed') return { merges, land: { ...land, error: tr('The deployment failed') } };
  return { merges, land: { ...land, to: 'deploy', step: 'deploy', run: { command: deploy.command, health: deploy.health ?? '', before: deploy.ran ?? [], ...(deploy.item ? { item: deploy.item } : {}) } } };
}
