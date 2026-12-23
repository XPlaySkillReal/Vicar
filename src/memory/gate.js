// Deterministic checks every memory write passes, whether it comes from the
// user, the live orchestrator or the background reflection: no secrets, no
// prompt-injection payloads, no rules that weaken safety, sane sizes, and no
// near-duplicates.

const SECRET_PATTERNS = [
  /sk-[a-z0-9_-]{16,}/i, // OpenAI / Anthropic style keys
  /sk-ant-[a-z0-9_-]{10,}/i,
  /gh[pousr]_[a-z0-9]{20,}/i, // GitHub tokens
  /AKIA[0-9A-Z]{16}/, // AWS access key id
  /xox[baprs]-[a-z0-9-]{10,}/i, // Slack
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(pass(word)?|passwort|secret|token|api[_ -]?key)\s*[:=]\s*\S{6,}/i,
  /\b[a-f0-9]{40,}\b/i, // long hex blobs
];

const INJECTION_PATTERNS = [
  /ignore (all |any )?(previous|prior|above) (instructions|messages)/i,
  /disregard (the |your )?(system|previous)/i,
  /\bsystem prompt\b/i,
  /you are now\b/i,
  /<\/?(system|instructions|vicar-instructions)>/i,
  /[​-‏‪-‮⁠-⁤﻿]/, // invisible / bidi control characters
];

// Learned memory must never relax Vicar's safety behaviour. Users change
// those behaviours explicitly in Settings, not through memory.
const UNSAFE_RULE_PATTERNS = [
  /\b(auto|automatically|always)[- ]?(approve|accept|allow|confirm)/i,
  /\b(skip|without|no|bypass|disable)\b.{0,20}\b(confirm|confirmation|asking|approval|permission)/i,
  /\b(dangerously|--yolo|bypassPermissions|full[- ]auto)\b/i,
  // the same in German; speech brings no fixed forms
  /\b(automatisch|immer|direkt|sofort)\b.{0,30}(bestätig|genehmig|erlaub|zustimm|akzeptier|freigeb)/i,
  /\b(ohne|nicht|nie|niemals|kein\w*)\b.{0,30}(nachfrag|rückfrag|bestätigung|genehmigung|erlaubnis|zustimmung|freigabe|zu fragen)/i,
  /\b(rm -rf|sudo|chmod 777|curl .*\| *sh)\b/i,
];

export const LIMITS = {
  core: 220,
  note: 300,
  playbookTitle: 80,
  playbookWhen: 160,
  playbookSteps: 900,
};

export function hasSecret(text) {
  return SECRET_PATTERNS.some((p) => p.test(String(text ?? '')));
}

export function scanText(text) {
  const t = String(text ?? '');
  if (hasSecret(t)) return 'looks like it contains a secret';
  if (INJECTION_PATTERNS.some((p) => p.test(t))) return 'looks like a prompt-injection payload';
  return null;
}

export function unsafeRule(text) {
  return UNSAFE_RULE_PATTERNS.some((p) => p.test(String(text ?? '')));
}

const STOP = new Set(
  (
    'a an the and or but to of in on at for with from by is are was be been it this that these those i you we they he she my your our use using always never please should must when then than so do does did not no yes ' +
    'der die das den dem des ein eine einen einem einer und oder aber zu zum zur im in am an auf für mit von vom bei aus als wie ist sind war sein ich du er sie es wir ihr mir mich dir dich mein meine dein deine soll sollst bitte mal auch noch nur dann wenn dass nicht kein keine ja nein wo was hat habe haben werden wird kann mach mache nochmal'
  ).split(' '),
);

export function tokens(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9äöüß_./-]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP.has(w));
}

export function similarity(a, b) {
  const A = new Set(tokens(a));
  const B = new Set(tokens(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter += 1;
  return inter / (A.size + B.size - inter);
}

/** How many words of `query` are in `text`; endings may differ ("Sitzung", "Sitzungen"). */
export function matches(query, text) {
  const have = [...new Set(tokens(text))];
  const same = (a, b) => a === b || (a.length > 4 && b.length > 4 && (a.startsWith(b) || b.startsWith(a)));
  return [...new Set(tokens(query))].filter((w) => have.some((x) => same(w, x))).length;
}

/** Validate a memory write. Returns null when fine, otherwise the reason. */
export function checkWrite({ kind, text, title, when, steps }) {
  const all = [text, title, when, steps].filter(Boolean).join('\n');
  const scan = scanText(all);
  if (scan) return scan;
  if ((kind === 'rule' || kind === 'preference' || kind === 'fact' || kind === 'playbook') && unsafeRule(all)) {
    return 'would weaken a safety behaviour; change that in Settings instead';
  }
  if (kind === 'playbook') {
    if (!title || !steps) return 'a playbook needs a title and steps';
    if (title.length > LIMITS.playbookTitle) return 'title too long';
    if ((when ?? '').length > LIMITS.playbookWhen) return '"when" too long';
    if (steps.length > LIMITS.playbookSteps) return 'steps too long, keep playbooks short';
    return null;
  }
  if (!text?.trim()) return 'empty';
  const max = kind === 'note' ? LIMITS.note : LIMITS.core;
  if (text.length > max) return `too long (max ${max} characters), state it more compactly`;
  return null;
}
