// What Vicar says about a result by itself, without a call of a model: the
// first line is the sentence its agent began its answer with, which is spoken;
// the facts below it are what the check and the landing found.

import { gateFacts, landFacts, openPoints, pointWords, resultState } from '../../web/js/results.js';
import { headline } from '../../web/js/headline.js';
import { tr } from '../../web/js/i18n.js';

const nameOf = (task, thread) => thread?.title || task.sessionLabel;
const lines = (list) => list.filter(Boolean).join('\n');
const bullets = (list) => lines(list.filter(Boolean).map((x) => `- ${x.replace(/\s*\n\s*/g, ' ')}`));

/** After the check (gate.js). */
export function checkedReport(task, thread) {
  const { gate, result } = task;
  const title = nameOf(task, thread);
  const said = headline(result ?? '') || tr('It is done.');
  // Nothing changed: the answer is the result.
  if (!gate.files) return lines([tr('“{title}”: {said}', { title, said }), ...rest(result, said), bullets([...gateFacts(gate), ...openPoints(gate).map(pointWords)])]);
  const open = openPoints(gate);
  const first = open.length ? tr('Open points in “{title}”: {n}. {said}', { title, n: open.length, said }) : tr('“{title}”: {said}', { title, said });
  return lines([first, '', bullets([tr('files changed: {n}', { n: gate.files }), ...gateFacts(gate)]), ...(open.length ? ['', bullets(open.map(pointWords))] : [])]);
}

const rest = (result, said) => {
  const text = String(result ?? '').trim();
  return text.length > said.length + 5 ? ['', text] : [];
};

/** After the landing (land.js), or where it stopped. */
export function landReport(task, thread) {
  const { land } = task;
  const title = nameOf(task, thread);
  if (land.error || land.ask) {
    const what = { merge: tr('“{title}” is not merged.', { title }), push: tr('“{title}” is not pushed.', { title }), deploy: tr('“{title}” is not deployed.', { title }) }[land.failed ?? 'merge'];
    return lines([`${what} ${land.error ? headline(land.error) : askWords(land.ask)}`, ...(land.error && land.error.trim().includes('\n') ? ['', '```', land.error.trim().slice(0, 1500).replaceAll('```', "'''"), '```'] : [])]);
  }
  return tr('“{title}”: {how}.', { title, how: landFacts(land).join(', ') });
}

const askWords = (ask) =>
  ask.kind === 'deploy' ? tr('How this project is deployed needs your yes.') : ask.commits.length ? tr('{n} other commits would go out with it.', { n: ask.commits.length }) : tr('The push would set off {files}.', { files: ask.deploys.join(', ') });

/**
 * What a phone offers as buttons: [{ label, to } or { label, fix }]. Only what
 * can be decided without seeing more than the notification says.
 */
export function choicesFor(task, thread) {
  const { gate, land } = task;
  const state = resultState(task, thread);
  if (!gate?.at || !gate.own || !gate.files) return [];
  const labels = { merge: tr('Merge'), push: tr('Push'), deploy: tr('Deploy') };
  if (state === 'ready') return (gate.to ?? ['merge']).map((to) => ({ label: labels[to], to }));
  if (state === 'needs_you' && (openPoints(gate).length || land?.conflict)) return [{ label: tr('Let the agent fix it'), fix: true }];
  return [];
}
