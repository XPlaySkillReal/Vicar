// The jobs of Ultra: what is being done for you, how far it is, what was
// checked, and the decisions that wait for you.

import { clockTime, h, icon } from '../dom.js';
import { del, post } from '../api.js';
import { agentName, findThread } from '../store.js';
import { toastError } from '../toast.js';
import { tr } from '../i18n.js';

const STATES = { working: 'at work', checking: 'being checked', needs_you: 'needs you', gave_up: 'open defects', ready: 'checked', deploying: 'being deployed', done: 'done', stopped: 'stopped' };
const ITEM = { waiting: 'waits', working: 'at work', asks: 'needs you', checking: 'being checked', passed: 'checked', gave_up: 'stopped with open defects', stopped: 'left out' };
const VERDICT = { met: 'met', partly: 'partly met', missing: 'missing' };

const opened = new Set(); // cards whose details you unfolded; survives redraws

export const openJobs = (ultra) => ultra.jobs.filter((j) => j.state !== 'done' && j.state !== 'stopped');

export function jobCard(job, { open, send }) {
  const over = job.state === 'done' || job.state === 'stopped';
  const done = job.items.filter((i) => i.state === 'passed').length;
  const tone = job.paused ? '' : job.state === 'needs_you' || job.state === 'gave_up' ? '.amber' : job.state === 'done' ? '' : '.blue';
  return h(
    `section.card.job-card${over ? '.over' : ''}`,
    { 'aria-label': job.title },
    h(
      'div.card-head',
      h(`span.tag${tone}`, tr(job.paused ? 'paused' : STATES[job.state])),
      h('strong.grow.job-title', job.title),
      h('span.faint', tr('{n} of {total}', { n: done, total: job.items.length })),
      over
        ? h('button.icon-btn', { type: 'button', title: tr('Take it off the list'), 'aria-label': tr('Take it off the list'), onclick: () => del(`/api/jobs/${job.id}`).catch(toastError) }, icon('close'))
        : h('button.icon-btn', { type: 'button', title: tr('Stop this job'), 'aria-label': tr('Stop this job'), onclick: () => confirm(tr('Stop “{title}”? What was done so far stays.', { title: job.title })) && post(`/api/jobs/${job.id}/stop`).catch(toastError) }, icon('stop')),
    ),
    over ? null : job.items.map((i) => itemRow(i, open)),
    job.paused || over || !job.items.some((i) => i.state === 'gave_up') ? null : restBox(job),
    job.paused || over || !job.items.some((i) => i.awaits) ? null : h('div.card-acts', h('button.btn', { type: 'button', onclick: () => post(`/api/jobs/${job.id}/unreviewed`).catch(toastError) }, tr('Go on without an independent review'))),
    job.paused ? null : job.needs.map((n) => needBox(n, send)),
    details(job, open, over),
  );
}

function itemRow(i, open) {
  const mark = i.state === 'passed' ? icon('check') : i.state === 'working' || i.state === 'checking' ? h('span.spin') : h('span.dot');
  const text = [i.awaits && i.state === 'checking' ? i.awaits.until ? tr('waits for a reviewer, usage limit until {when}', { when: clockTime(i.awaits.until) }) : tr('waits until Claude Code or Codex is signed in to review it') : tr(ITEM[i.state] ?? i.state), i.rounds && i.state !== 'passed' ? tr('sent back {n}×', { n: i.rounds }) : null].filter(Boolean).join(' · ');
  return h('button.agent-row', { type: 'button', disabled: !i.thread || !findThread(i.thread), onclick: () => open(i.thread) }, mark, h('span.agent-text', h('span.agent-title', i.title), h('span.agent-last', text)), icon('chevron'));
}

function needBox(n, send) {
  const answer = (option) => send({ type: 'need', id: n.id, option });
  return h(
    'div.job-need',
    h('div.ask-title', n.title),
    n.detail ? (n.kind === 'ask' ? h('p.faint', n.detail) : h('pre.out', n.detail)) : null,
    h('div.card-acts', n.options.map((o, i) => h(`button.btn${i === 0 ? '.primary' : ''}`, { type: 'button', onclick: () => answer(i) }, o)), n.words ? h('span.faint.card-hint', tr('Or answer in your own words.')) : null),
  );
}

/** What rests with open defects. No question: it stays until you want something of it. */
function restBox(job) {
  const act = (action) => () => post(`/api/jobs/${job.id}/defects`, { action }).catch(toastError);
  return h(
    'div.job-need',
    job.items.filter((i) => i.state === 'gave_up').map((i) => [h('div.ask-title', i.title), h('pre.out', (i.evidence?.findings ?? []).join('\n\n'))]),
    h('div.card-acts', h('button.btn', { type: 'button', onclick: act('again') }, tr('Try again with a fresh agent')), h('button.btn', { type: 'button', onclick: act('accept') }, tr('Accept it as it is'))),
  );
}

/** What was agreed on and what was found. */
function details(job, open, over) {
  const key = job.id;
  return h(
    'details.worked',
    { open: opened.has(key), ontoggle: (ev) => ev.target === ev.currentTarget && (ev.target.open ? opened.add(key) : opened.delete(key)) },
    h('summary', h('span', tr('Goal and proof')), icon('chevron')),
    h(
      'div.fold-body.job-more',
      h('p', job.goal),
      job.criteria.length ? h('ul', job.criteria.map((c) => h('li', c))) : null,
      job.assumptions.length ? h('p', h('strong', `${tr('Assumed')}: `), job.assumptions.join('; ')) : null,
      over ? job.items.map((i) => itemRow(i, open)) : null,
      job.items.filter((i) => i.evidence).map((i) => proof(i)),
    ),
  );
}

function proof(i) {
  const e = i.evidence;
  const facts = [
    e.accepted ? tr('You accepted it with open defects.') : null,
    e.files === null ? null : tr('{n} files changed', { n: e.files }),
    e.checks.length ? e.checks.map((c) => `${c.name} ${c.ok ? '✓' : '✗'}${c.flaky ? ` (${tr('only when run again')})` : ''}`).join(', ') : tr('without a test run'),
    e.reviewers.length ? tr('reviewed by {names}', { names: e.reviewers.map((r) => agentName(r.agent)).join(', ') }) : tr('not reviewed independently'),
    e.notes.includes('pushed') ? tr('Careful: the agent pushed its branch, although it was told not to.') : null,
  ];
  return h(
    'div.job-proof',
    h('strong', i.title),
    h('p.faint', facts.filter(Boolean).join(' · ')),
    e.criteria.length ? h('ul', e.criteria.map((c) => h('li', h(`span${c.state === 'met' ? '' : '.bad-text'}`, `${tr(VERDICT[c.state])}: `), c.text, h('div.faint', c.proof)))) : null,
    e.findings.length ? h('pre.out', e.findings.join('\n\n')) : null,
  );
}

/** What the "hands off" of a thread's menu needs. */
export const handsOff = (thread, off) => post(`/api/threads/${encodeURIComponent(thread)}/ultra`, { off }).catch(toastError);
