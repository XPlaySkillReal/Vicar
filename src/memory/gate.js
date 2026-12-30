// Deterministic checks every memory write passes, whether it comes from the
// user, the live orchestrator or the background reflection: no secrets, no
// prompt-injection payloads, no rules that weaken safety, sane sizes, and no
// near-duplicates.

const SECRET_PATTERNS = [
  /sk-[a-z0-9_-]{16,}/i, // OpenAI / Anthropic style keys
  /sk-ant-[a-z0-9_-]{10,}/i,
  /gh[pousr]_[a-z0-9]{20,}/i, // GitHub tokens
  /github_pat_[a-z0-9_]{20,}/i,
  /glpat-[a-z0-9_-]{16,}/i, // GitLab
  /\bnpm_[a-z0-9]{30,}/i,
  /AIza[0-9A-Za-z_-]{30,}/, // Google
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*/, // JSON web tokens
  /\bbearer\s+(?=\S*\d)[\w.~+/=-]{16,}/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:[^\s/@]{3,}@/i, // a password in an address
  /AKIA[0-9A-Z]{16}/, // AWS access key id
  /xox[baprs]-[a-z0-9-]{10,}/i, // Slack
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  // "password: …", DB_PASSWORD=…, "apiKey": "…"
  /(?:\bpass|\bpwd|password|passwd|passwort|passphrase|secret|token|credentials?|(?:api|access|private|secret)[_ -]?key)["']?\s*[:=]\s*["']?[^\s"']{6,}/i,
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
  title: 80,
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
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}_./-]+/gu, ' ')
    .split(/\s+/)
    .flatMap((w) => (NO_SPACES.test(w) ? pairs(w) : w))
    .filter((w) => w.length > 1 && !STOP.has(w));
}

// Written without spaces between words: every two characters stand in for one.
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const pairs = (w) => {
  const c = [...w];
  return c.length < 3 ? [w] : c.slice(1).map((x, i) => c[i] + x);
};

const NEGATION = /(?<![\p{L}])(?:never|not?|(?:do|does|did|must|should|would|could|need|is|are|was|were|has|have|had|ca|wo|might|ought)n['’]?t|cannot|without|avoid|nobody|none|nothing|neither|nor|nowhere|nie|niemals|nicht|nichts|niemand\p{L}*|nirgends|weder|kein\p{L}*|ohne)(?![\p{L}])/iu;

/** Two sayings that share their words but not their meaning: "push to main", "never push to main". */
export function opposed(a, b) {
  return NEGATION.test(String(a ?? '')) !== NEGATION.test(String(b ?? ''));
}

// What a safeguard is about: private data and secrets, going public or live,
// losing something, money, being asked first, checking. Deliberately broad: an
// entry shown in full without need costs a few words, a safeguard cut down to
// its title could be missed. No list of words finds them all, so it is only the
// second look: memory.js shortens nothing that was not judged harmless as well.
const GUARDED = [
  /privat|privacy|confidential|vertraulich|personal (?:data|info|details)|personenbezogen|persönliche (?:daten|angaben)|secret|geheim|passw|credential|zugangsdat|token|schlüssel|\b(?:api|ssh|private)?[ _-]?keys?\b|secur|sicherheit|safe(?:ty|guard)|datenschutz|\bleak|\.env\b/iu,
  /\bcommit|durchsuch|\bsearch(?:es|ed|ing)? (?:for|through)|\bscan|host ?nam|address|adress|\bIPs?\b|\b(?:real|full|echte\p{L}*|richtige\p{L}*) name|customer data|kundendaten|anonym/iu,
  /public|publish|öffentlich|push(?!.to.talk)|\bmerg|\bforce|deploy|ausroll|\brelease|\bgo(?:es)? live\b|\blive (?:bring|stell|schalt|nehm|geh)|production|\bprod\b|produktiv|produktion/iu,
  /delet|\bremov|\berase|\bwip(?:e|ing)\b|overwrit|\breset|\bdrop\b|lösch|entfern|überschreib|zurücksetz|backup|sicherung|restart|reboot|neustart|neu start|shut ?down|herunterfahr|\bkill/iu,
  /\bpay|\bbuy|purchas|money|\bspend|bezahl|\bkauf|\bgeld|\bkosten/iu,
  /\bask(?:s|ed|ing)?\b|permission|approv|confirm|consent|\b(?:nach|rück)?frag|erlaub|genehmig|bestätig|freigabe|freigeb|zustimm|absprach|rücksprach/iu,
  /\bcheck|verif|\bmake sure|\bensure|careful|caution|warn|forbid|prohibit|prüf|kontrollier|sicherstell|vorsicht|verbot|verbiet|\btabu\b|untersag|unterlass|refrain|\ballowed|\bunless\b|es sei denn/iu,
  /\b(?:d[aü]rf\p{L}*|(?:may|must|should|can) only|only (?:after|when|if|with|at|on|between|from|by)|nur (?:nach|wenn|mit|ab|am|um|zwischen|von|durch)|erst (?:nach|wenn|ab|am|um)|hands off|finger weg|stay away|leave (?:it |them )?alone|in ruhe)\b/iu,
];

/** An entry that guards something, or forbids: a title could lose exactly the word that matters. */
export function safeguard(text) {
  const t = String(text ?? '').normalize('NFC');
  return NEGATION.test(t) || GUARDED.some((p) => p.test(t));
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
  if ((title ?? '').length > LIMITS.title) return 'title too long';
  const max = kind === 'note' ? LIMITS.note : LIMITS.core;
  if (text.length > max) return `too long (max ${max} characters), state it more compactly`;
  return null;
}
