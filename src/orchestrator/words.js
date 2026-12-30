// What your own words say about merging, pushing and deploying. The orchestrator
// reads them as well; this is what holds when it overlooks something.

export const MERGE = /\bmerg(?:e|en|ed|ing|st|t)\b|\bgemerg[etd]+\b|\bzusammenf(?:ü|ue)hr/;
const PUSH = /\b(?:ge)?push(?:e|en|es|ed|ing|st|t)?\b/;
const AGAIN = /\b(?:again|retry|another (?:try|go|attempt)|once more|go on|continue|resume|keep (?:going|trying)|yes|noch ?mals?|noch ?einmal|noch einen versuch|erneut|weiter\w*|fortsetzen|ja)\b/;
const AS_IS = /\b(?:accept\w*|as it is|good enough|akzeptier\w*|annehmen|nimm (?:es|das|ihn|sie)|so wie (?:es|er|sie) ist|gut genug|reicht (?:mir )?so|passt so)\b/;
const NOT = /\b(?:not|don'?t|never|without|no|nicht|kein\w*|ohne|nie|niemals)\b/;
/** "without asking" forbids nothing. */
const plainWords = (text) =>
  String(text ?? '')
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/\bohne (?:\w+ )?(?:zu fragen|nachzufragen|(?:nach|rück)fragen?)\b|\bwithout asking\b|\bdon'?t ask\b|\bnicht (?:nach)?fragen\b/g, ' ');

/** Whether you do not want that, in one part of what you said: "fix it, but do not push". */
const forbids = (re, text) => plainWords(text).split(/[.,;!?\n]|\b(?:und|and|aber|but)\b/).some((part) => re.test(part) && NOT.test(part));
/** Whether you ask for that now. "Can you push it?" does, "did you push it?" does not. */
export const asksFor = (re, text) => {
  const t = plainWords(text);
  return re.test(t) && !NOT.test(t) && (!t.includes('?') || /^\W*(?:\w+\W+){0,3}(?:kannst|könntest|würdest|can|could|would) (?:du|you)\b/.test(t));
};
export const wantsPush = (text) => asksFor(PUSH, text);
/** Whether these words of the user want work that rests with defects to go on, or taken as it is. */
export const wantsAgain = (text) => asksFor(AGAIN, text);
export const wantsAsIs = (text) => asksFor(AS_IS, text);
export const forbidden = (text) => ({ merge: forbids(MERGE, text), push: forbids(PUSH, text) });

// Deploying. No list of words knows every way to say "no" or "ask me first", so
// there are not two outcomes but three: a clear "no" holds the deployment, a
// clear go-ahead (made of known words only) or silence lets it go, and anything
// else you say about it leads to a question. What is not understood never
// deploys by itself.
const DEPLOY = /\b(?:re)?deploy\w*/;
// "live" as what becomes of it ("make it live", "push the new version live now"), not as a word for a thing ("the live chart").
const LIVE_END = String.raw`\blive\b(?=\W*$|\s*[.,;:!?)]|\s+(?:yet|now|today|tonight|tomorrow|already|again|anywhere|before|until|till|unless|without|by|for|on|in|at|to|when|if|once|after|and|or|nor|please|und|oder|bitte|machen|pushen|schieben|spielen|sein|sehen|haben|werden|gemacht|gepusht|geschoben|gespielt)\b)`;
const TO_LIVE = String.raw`\b(?:mak(?:e|es|ing)|made|push(?:es|ed|ing)?|get(?:s|ting)?|got|set(?:s|ting)?|turn(?:s|ed|ing)?|switch(?:es|ed|ing)?|send(?:s|ing)?|sent|mov(?:e|es|ed|ing)|ship(?:s|ped|ping)?|roll(?:s|ed|ing)?|launch(?:es|ed|ing)?|mach(?:e|st|t)?|push(?:e|st|t)|schieb(?:e|st|t)?|spiel(?:e|st|t)?|schalt(?:e|est|et)?|stell(?:e|st|t)?|setz(?:e|t)?|bring(?:e|st|t)?|nimm|nehme)`;
const THAT = String.raw`(?:it|this|that|them|these|those|everything|anything|all|es|das|dies|sie|ihn|alles|(?:the|this|that|these|any|my|our|die|der|den|das|diese\w*)(?: [\w-]+){1,3})`;
const MAKE_LIVE = new RegExp(`${TO_LIVE} ${THAT}(?: (?:to|be|go|right|straight|directly|jetzt|gleich|direkt|sofort|bitte|noch|nicht|schon|mal|erst|einfach|dann|danach))* ${LIVE_END}`);
const GO_LIVE = new RegExp(`${MAKE_LIVE.source}|${/\bausliefer\w*|\bausrollen\b|\broll(?:ing)? (?:\w+ )?out\b|\bveröffentlich\w*|\bpublish\w*|\breleas(?:e|ing)\b(?! notes)|\b(?:go|going|put|take|bring)\b.*\blive\b|\blive (?:gehen|bringen|stellen|schalten|nehmen|setzen)\b|\bto production\b|\bin produktion (?:bringen|nehmen|geben|stellen)\b/.source}`);
const ANY_DEPLOY = /deploy/;
const ANY_LIVE = new RegExp(
  [
    GO_LIVE.source,
    /\baus(?:ge|zu)?(?:liefer|roll)\w*/, // ausgeliefert, auszurollen
    /\broll(?:ed|s|ing)?[ -]?(?:\w+ )?out\b|\brollouts?\b/,
    /\b(?:ge)?releas(?:e|es|ed|en|ing|t|ter?)\b(?! notes)|\bgepublish\w*/,
    /\b(?:goes|went|gone|taken|brought|made|be)\b.*\blive\b/,
    /\blive ?(?:zu ?)?(?:ge(?:gangen|bracht|stellt|schaltet|nommen|setzt|ht)|gehen|bringen|stellen|schalten|nehmen|setzen)\b/,
    /\bship(?:s|ped|ping)? (?:it|this|that|them|anything|yet|to)\b/,
    /\b(?:go|goes|going|put|take|bring)\b.*\bonline\b|\bonline (?:zu ?)?(?:ge(?:hen|gangen|bracht|stellt|schaltet|nommen)|bringen|stellen|schalten|nehmen)\b/,
    /\b(?:rolle?|liefere?)\b.*\baus\s*$/,
    /\b(?:in(?:to)?|to|on|auf) (?:die |der )?(?:production|produktion|prod)\b|\bproduktiv (?:ge|zu |setz|schalt|nehm)\w*/,
  ]
    .map((p) => p.source ?? p)
    .join('|'),
);
// The "no" after the verb: "rolle das noch nicht aus", "ausgeliefert wird es nicht".
const LIVE_NOT = /\b(?:veröffentliche?|release|publishe?|(?:liefere?|rolle?)(?=.*\baus\b))(?: (?:das|dies\w*|es|sie|ihn|die|den|bitte|noch|mal|jetzt|erstmal|auf keinen fall))* (?:nicht|nie|niemals|nichts)\b|\b(?:ausgeliefert|ausgerollt|veröffentlicht|gereleas\w+) (?:wird|werden|soll\w*|darf|dürfen)\b.*\b(?:nicht|nichts|nie|niemals|später)\b/;
const NOT_DEPLOY = new RegExp(`${NOT.source}|\\b(?:avoid|skip|leave|wait|later|hold off|refrain|warte|später|verzichte\\w*)\\b|\\bich\\b.*\\bselb(?:st|er)\\b|\\bmyself\\b|\\bnichts\\b|\\b(?:cannot|dont|neither|nor|nothing|nobody|weder|niemand|keinesfalls)\\b|\\b(?:must|should|shall|need)n'?t\\b|\\b(?:can|won|is|are)'t\\b`);
const mentions = (p) => ANY_DEPLOY.test(p) || ANY_LIVE.test(p) || /\b(?:nicht|not) (?:live|online)\b/.test(p) || (NEVER_LIVE.test(p) && FORBIDS.test(p.replace(TELLS, ' ')));
/** A "no" that forbids something, and with it all that follows in its list. */
const FORBIDS = new RegExp(`${NOT.source}|\\b(?:avoid|refrain|dont|neither|nor|nothing|nichts|weder|keinesfalls|cannot|forbidden|prohibited|verboten|untersagt|tabu|vermeide\\w*|unterlass\\w*|verzichte\\w*|nein)\\b|\\b(?:must|should|shall|can|may|need)n'?t\\b`);
/** A "no" that only tells how things are: "the login does not work, fix it". */
const TELLS = /(?<!\byou )\b(?:does|did|is|are|was|were|has|have|can|could|will|would)(?: not\b|n'?t\b)|(?<!\byou )\bcannot\b|\b(?:there(?:'s| is| are| was| were)|has|have|shows?|gibt|hat|haben|zeigt) (?:\w+ )?(?:no|kein\w*|nicht)\b|\b(?:geht|gehen|funktionier\w+|klapp\w+|läuft|laufen|lädt|laden|stimm\w+|starte\w*|reagier\w+|erschein\w+|kommt|ist|sind|war|waren|passt|findet|speichert|wird)\b[^,]*\bnicht\b/g;
const OR = /(?:^|\s)(?:or|oder|nor|noch|and\/or|und\/oder)\s/;
/** Nothing but the "no": "do not, under any circumstances, deploy". */
const BARE = /^\W*(?:(?:please|bitte|also|aber|but|and|und|you|must|should|may|do)\W+)*(?:not|don'?t|never|avoid|refrain|nicht|niemals|nie|no|auf keinen fall|keinesfalls)(?: (?:ever|jemals|yet|noch))?\W*$/;
/** A request of its own behind a "no" about something else: "do not touch the tests, and deploy it". */
const OWN = /^\s*(?:and|und|just|please|bitte)\b|\bdeploy\w* (?:it|this|that|das|es|alles|everything)\b|\b(?:go|bring it|take it|put it) live\b/;
const LIST_VERBS = /\b(?:ge)?push|merg|commit|delet|lösch|restart|\bneu ?start/;

/** "Not without my yes" and "not until I say so" want the question, not a no for good. */
const UNTIL_YOU = /\bwithout (?:asking|checking with|my|me|our|telling)\b|\bohne (?:mich|mein\w*|unser\w*|dass ich|(?:\w+ )?(?:zu fragen|nachzufragen|rücksprache|(?:nach|rück)fragen?))|\b(?:until|till|unless|before) (?:i|we)\b|\b(?:bis|bevor|ehe|außer) (?:ich|wir)\b/;
const TELL = /\b(?:ask|consult|ping|tell|show|notify|warn|inform|call|remind|wait for) (?:me|us)\b|\b(?:check|talk|speak|confirm|clear it|agree)(?: \w+){0,2} with (?:me|us)\b|\blet (?:me|us) (?:know|see|look|check|test|decide|try|review)\b|\b(?:frag\w*|sag\w*|zeig\w*|meld\w*|informier\w*|warn\w*|gib|ruf\w*)\b(?: \w+){0,3} (?:mich|mir|uns)\b|\b(?:mich|mir|uns|bei mir)\b.*\b(?:frag\w*|zeigen|melden|informieren|warnen|abstimmen)\b|\b(?:frag\w*) (?:nach|vor\w*|erst|zuerst)\b/;
const FIRST = /\b(?:first|before\w*|until|vorher|davor|zuvor|bevor|ehe|erst|zuerst|vor|bis)\b/;
const YOUR_YES = /\b(?:my|our) (?:\w+ )?(?:ok(?:ay)?|approval|permission|yes|confirmation|consent|go|go-ahead|sign-?off)\b|\b(?:mein\w*|unser\w*) (?:\w+ )?(?:ok(?:ay)?|freigabe|zustimmung|erlaubnis|bestätigung|einverständnis|go|ja)\b/;
/** Somebody or something has a say in it. */
const TERMS = /\b(?:i|me|my|we|us|our|ich|mir|mich|mein\w*|wir|uns|unser\w*|first|erst|vorher|zuerst|zuvor|before|bevor|ehe|until|till|bis|unless|except|außer|only|nur|ask\w*|frag\w*|nachfrag\w*|rückfrag\w*|rücksprache|confirm\w*|bestätig\w*|approv\w*|freigabe|freigeben|freigegeben|permission|erlaubnis|zustimmung|manual\w*|manuell|abstimm\w*|abgestimmt|hold|stop|stopp|halt)\b/;
/** What is live, or a way of going there that ANY_LIVE does not know: only together with a "no" it says something about deploying. */
const NEAR_LIVE = new RegExp(`${LIVE_END}|${/\blive[ -]?(?:site|servers?|systeme?|version|environment|instance|app|page|umgebung|seite|betrieb)\b|\b(?:production|produktion|produktiv\w*|prod)\b|\b(?:launch|upload|install|activate|enable)\w* (?:it|this|that|them|anything|everything)\b|\b(?:on|onto|to) the servers?\b|\bauf (?:den|dem|die) servern?\b|\b(?:to|for) (?:the |our |my )?(?:users|customers|public)\b|\b(?:hochladen|hochgeladen|hochzuladen|einspielen|eingespielt|einzuspielen|freischalten|freigeschaltet|freizuschalten)\b/.source}`);
/** Keeping away from something is a "no" as well. */
const AWAY = /\b(?:keep\w*|leave|hands off|stay away|off limits|finger weg|lass\w*|bleibt?|bleiben)\b/;
const barsLive = (t, above) => {
  const pieces = t.replace(THINGS, (m) => (/^(?:on|in|auf)\b/.test(m) && (FORBIDS.test(t.replace(TELLS, ' ')) || AWAY.test(t)) ? m : ' ')).split(/[,;]|\b(?:but|aber|then|dann)\b/);
  return pieces.some((p, i) => {
    if (!NEAR_LIVE.test(p)) return false;
    if (above && FORBIDS.test(above.replace(TELLS, ' '))) return true;
    const bars = (q) => FORBIDS.test(q.replace(TELLS, ' ')) || AWAY.test(q);
    return bars(p) || (OR.test(` ${p}`) && pieces.slice(0, i).some(bars));
  });
};
/** "I don't want it live", "das will ich nicht gleich live": whatever the verb is. */
const NEVER_LIVE = new RegExp(`\\b(?:want|need|have|see|let|will|möchte|soll\\w*|darf|dürfen|muss)\\b.*${LIVE_END}`);
/** A thing with deploying in its name, and where something happens: no word about what to do. */
const THINGS = /\b(?:deploy(?:ment)?|publish|release|rollout)[ -]?(?:scripts?|skripte?|buttons?|knopf|page|seite|logs?|tests?|notes|dialog|menu|menü)\b|\b(?:released|published|deployed|veröffentlichte\w*|ausgelieferte\w*) (?:version|package|app|page|site|paket|seite)\b|\brollout page\b|\b(?:on|in|auf)(?: der| the)? (?:production|produktion|prod)\b/g;
/** All a clear go-ahead is made of, besides the words for deploying. */
const PLAIN = new Set(
  `please bitte it this that them all everything whole das es sie die der den dem dies dieses alles ganze the a to too also auch and und auf in into on onto from
  now jetzt gleich directly direkt sofort immediately right away straight can could may should will would must shall you do so kannst könntest würdest darfst
  soll sollte sollst kann darf muss wird werden wurde be then afterwards after dann danach anschließend anschliessend am at the end ende zum schluss finally schließlich
  mal doch einfach just simply yes ja ok okay sure klar gerne when once as soon if wenn sobald falls is are ist sind done finished ready complete completed
  fertig erledigt bereit works work working funktioniert geht klappt läuft tests test checks pass passes passed passing green grün durch bestanden bestehen
  checked verified tested geprüft getestet merge merged mergen merge gemergt gemerged push pushed pushe pushen gepusht commit committe committen
  yourself automatically automatisch by itself on its own von allein alleine selbstständig server mach make sure
  release released rolle roll rolled out aus liefere liefer ausliefern ausgeliefert ausrollen ausgerollt live bring bringe bringen gebracht go going put take get set
  gehen stellen stelle schalten schalte nehmen nimm setzen setze gestellt geschaltet genommen production produktion prod publish published veröffentliche npm yarn pnpm bun run
  veröffentlichen veröffentlicht ship online`.split(/\s+/),
);
const isPlainGo = (clause) => clause.split(/[^\p{L}\d']+/u).every((w) => !w || /^(?:ge)?(?:re)?deploy/.test(w) || PLAIN.has(w));
const STATUS = /^\W*(?:did|has|have|is|are|was|were|when|why|how|what|where|which|hast|hat|haben|ist|sind|wurde|wann|warum|wieso|wie|was|wo|welche\w*)\b.*\?/;

/**
 * Your words in sentences, with line breaks and lists put together again: each
 * point of a list stands behind the line it belongs to ("Do not:" and then "- deploy").
 */
function sentencesOf(text) {
  const out = [];
  let head = null; // the line above a list
  let open = false; // the last sentence may go on in the next line
  let listed = false; // points of that list were there already
  let blank = false;
  let barred = false; // a point above forbids something
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    if (!raw.trim()) {
      blank = true;
      open = false;
      continue;
    }
    const point = /^\s*(?:(?:[-*•–+]|\d+[.)]|[a-z]\))\s+)(?:\[.?\]\s*)?(.*)$/i.exec(raw);
    const colon = head !== null && /:\W*$/.test(head);
    if (point || (colon && !(blank && listed))) {
      const words = (point ? point[1] : raw).trim();
      out.push({ text: words, head, barred });
      if (FORBIDS.test(lower(words).replace(TELLS, ' '))) barred = true;
      listed = true;
      open = false;
    } else {
      const words = raw.trim();
      if (open) out.at(-1).text += `, ${words}`;
      else out.push({ text: words, head: null, barred: false });
      head = out.at(-1).text;
      open = !/[.!?:]\W*$/.test(words);
      listed = barred = false;
    }
    blank = false;
  }
  // "or" and "nor" go on with the sentence before.
  return out.flatMap(({ text: t, head: h, barred: b }) => {
    const parts = t.replace(/[.;!]\s+(?=(?:or|oder|nor|noch)\s)/gi, ', ').match(/(?:[^.!?]|[.!?](?=\S))+[.!?]*/g) ?? [];
    const last = h?.match(/(?:[^.!?]|[.!?](?=\S))+[.!?]*/g)?.at(-1)?.trim();
    return parts.map((p) => ({ text: p.trim(), head: last ?? null, barred: b }));
  });
}
const lower = (text) => text.toLowerCase().replace(/[’‘]/g, "'");
/** Without the options of a command, and without what only says that no question is needed. */
const cleaned = (text) =>
  plainWords(lower(text).replace(/\b(?:do not|don'?t|never|(?:do not|don'?t) (?:need|have) to|no need to) ask(?: me| us)?\b(?: again)?(?: (?:first|before))?|\bfrag\w* (?:mich |uns )?(?:nicht|nie)\b(?: (?:mehr|nach|erst|vorher))*(?:,? bevor)?|\b(?:du )?(?:musst|brauchst) (?:mich |uns )?(?:nicht|nichts?) (?:erst |vorher |mehr )?(?:zu )?(?:nach)?(?:zu)?fragen\b|\bwithout asking(?: me| us)?\b(?: (?:first|again|before)\b)?|\bohne (?:mich |uns )?(?:vorher |erst |noch(?:mal)? )?(?:zu fragen|nachzufragen)\b/g, ' '))
    .replace(/(^|\s)--?[a-z][\w-]*/g, ' ')
    .replace(/\b(?:do not|don't) forget(?: to)?\b|\bnicht vergessen\b|\bvergiss nicht\b|\bwithout (?:a |any |further )?(?:question|confirmation)s?\b/g, ' ')
    .replace(/\b(everything|anything|all) but\b/g, '$1 except')
    .replace(/\b(?:for me|für mich|für uns)\b/g, ' ')
    .replace(/\bi(?:'d| would)? (?:want|like)(?: you)? to\b|\bich (?:will|möchte), dass du\b/g, ' ');

/** One sentence: 'no', 'ask', 'unclear' or null. */
function readSentence(sentence) {
  const how = readDeploy(sentence);
  if (how) return how;
  // Not understood, but a "no" near what is live: you are asked.
  return barsLive(cleaned(sentence.text), sentence.head ? cleaned(sentence.head) : '') ? 'unclear' : null;
}
function readDeploy({ text, head, barred }) {
  const raw = lower(text);
  if (mentions(raw) || (head && mentions(lower(head)))) {
    const whole = head ? `${lower(head)} ${raw}` : raw;
    const m = UNTIL_YOU.exec(whole);
    if (m && FORBIDS.test(whole.slice(0, m.index).replace(TELLS, ' '))) return 'ask';
  }
  const t = cleaned(text);
  const above = head ? cleaned(head) : '';
  if ((TELL.test(t) && FIRST.test(t)) || YOUR_YES.test(t) || (mentions(t) && TELL.test(above) && FIRST.test(above))) return 'ask';
  if (!mentions(t)) return mentions(above) && /\?$|\b(?:no|nein|not|nicht)\b/.test(t) ? 'ask' : null;
  if (/\b(?:everything|anything|all|alles) (?:except|außer|bis auf)\b.*(?:deploy|live|releas|publish|ausliefer|ausroll|veröffentlich)/.test(t)) return 'no';
  if (/\bdeploy\w*\b[^,]*\b(?:forbidden|prohibited|verboten|untersagt|tabu|off limits|nein)\b|\b(?:forbidden|prohibited|verboten|untersagt|tabu|nein)\b.*\bdeploy/.test(t)) return 'no';

  const negated = (p) => (NEVER_LIVE.test(p) && FORBIDS.test(p.replace(TELLS, ' '))) || /\bnicht (?:live|online)\b/.test(p) || LIVE_NOT.test(p) || NOT_DEPLOY.test(MAKE_LIVE.exec(p)?.[0] ?? '') || (ANY_DEPLOY.test(p) && NOT_DEPLOY.test(p)) || [...p.matchAll(new RegExp(ANY_LIVE, 'g'))].some((m) => NOT_DEPLOY.test(p.slice(0, m.index)));
  let doubt = barred;
  if (above && FORBIDS.test(above.replace(TELLS, ' '))) return 'no'; // a point below "Do not:"
  for (const part of t.split(/\b(?:aber|but|then|dann|danach|afterwards)\b/)) {
    const pieces = part.split(/[,;]/);
    for (const [i, p] of pieces.entries()) {
      if (negated(p)) return 'no';
      if (!mentions(p)) continue;
      const joined = OR.test(` ${p}`);
      for (const q of pieces.slice(0, i)) {
        if (BARE.test(q)) return 'no';
        if (!FORBIDS.test(joined ? q : q.replace(TELLS, ' '))) continue;
        if (joined || LIST_VERBS.test(q) || !OWN.test(p)) return 'no';
        doubt = true;
      }
    }
  }
  if (STATUS.test(t)) return null; // "did you deploy it?"
  // Only what is said in plain words is a go-ahead.
  const clauses = t.split(/[,;:()]|\b(?:und|and|then|dann|danach|afterwards|aber|but)\b/).filter((c) => /\S/.test(c));
  const about = clauses.filter((c) => mentions(c.replace(THINGS, ' ')));
  const rest = clauses.filter((c) => !isPlainGo(c));
  if (rest.length && about.length && TERMS.test(t)) return 'ask';
  if (doubt) return 'unclear';
  if (!about.length) return null;
  const asks = t.includes('?') && !/^\W*(?:\w+\W+){0,3}(?:kannst|könntest|würdest|can|could|would|will) (?:du|you)\b/.test(t);
  // "Deploy it once the boss has seen it": a condition Vicar cannot judge.
  return asks || about.some((c) => !isPlainGo(c)) || rest.some((c) => /^\W*(?:when|if|once|after|as soon as|as long as|provided|wenn|falls|sobald|nachdem|sofern|solange|während|unless)\b/.test(c)) ? 'unclear' : null;
}

/**
 * What you say about deploying, with the words it is in: { how, text }, or null when nothing speaks against it.
 * 'no': you do not want it, in doubt also at the end of a list ("do not push, merge or deploy").
 * 'ask': you want a say in it. 'unclear': it is about deploying, but not a clear go-ahead.
 */
export function aboutDeploy(text) {
  const found = sentencesOf(text).map((s) => ({ how: readSentence(s), text: s.head ? `${s.head} ${s.text}` : s.text }));
  for (const how of ['no', 'ask', 'unclear']) {
    const one = found.find((f) => f.how === how);
    if (one) return one;
  }
  return null;
}
/**
 * A "no" that says what it is about only in the question it answers ("Shall I
 * deploy it?" "No"): { how, text } as above, or null. `answers`: by question.
 * Always 'unclear', as a "no" to "Any objections to deploying?" means the opposite.
 */
export function noToDeploying(answers) {
  for (const [question, answer] of Object.entries(answers ?? {})) {
    const a = lower([answer].flat().join(', '));
    if ((NOT_DEPLOY.test(a) || FORBIDS.test(a)) && mentions(cleaned(question).replace(THINGS, ' '))) return { how: 'unclear', text: `${question} – ${[answer].flat().join(', ')}` };
  }
  return null;
}
/** Whether you do not want it deployed. */
export const forbidsDeploy = (text) => aboutDeploy(text)?.how === 'no';
/** "Das kann jetzt gedeployt werden" asks for it, "es wurde gedeployt" only tells. */
const LET_GO = /\b(?:soll|kann|darf|muss|can|may|should|must)\b.*(?:\b(?:ge(?:re)?deploy\w*|ausgeliefert|ausgerollt|veröffentlicht) werden\b|\bbe (?:released|rolled out)\b)/;
/** Whether you ask for it, with nothing that speaks against it. */
export const wantsDeploy = (text) => (asksFor(DEPLOY, text) || asksFor(GO_LIVE, text) || asksFor(LET_GO, text)) && !aboutDeploy(text);

/** Whether these words of the user ask for a merge, whatever Vicar thinks of the result. */
export function wantsMerge(text) {
  const t = String(text ?? '').toLowerCase();
  if (!/\bmerg(?:e|en|ed|ing|st|t)\b|\bgemerg[et]+\b|\bzusammenf(?:ü|ue)hr/.test(t)) return false;
  return !/\b(?:not|don't|dont|never|without|no|nicht|kein\w*|ohne|nie|noch)\b|\?/.test(t);
}
