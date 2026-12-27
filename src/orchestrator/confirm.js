// Is what the user said a yes or a no to "… Say yes or no"?
//
// Approving needs the whole sentence to be agreement: "ok, wait, don't" must
// not run anything. Declining is harmless, so a no is taken from the start of
// the sentence, in either language.

const YES = {
  en: ['yes', 'yeah', 'yep', 'yup', 'sure', 'ok', 'okay', 'confirm', 'confirmed', 'do it', 'go ahead', 'go for it', 'approve', 'approved', 'allow', 'allow it'],
  de: ['ja', 'jawohl', 'jap', 'jo', 'ok', 'okay', 'mach', 'mach das', 'mach es', 'mach schon', 'tu es', 'tu das', 'los', 'leg los', 'bestätige', 'bestätigen', 'bestätigt', 'einverstanden', 'in ordnung', 'erlaubt', 'erlaube es'],
};
// Words that may come with a yes without changing what it means.
const FILLER = {
  en: ['please', 'thanks', 'thank you', 'now', 'then'],
  de: ['bitte', 'danke', 'gern', 'gerne', 'klar', 'genau', 'mal', 'doch', 'dann', 'jetzt'],
};
const NO = [
  'no', 'nope', 'nah', 'cancel', 'stop', 'wait', 'hold on', "don't", 'dont', 'do not', 'deny', 'abort', 'reject',
  'nein', 'nee', 'nö', 'abbrechen', 'abbruch', 'stopp', 'halt', 'warte', 'moment', 'lass', 'lass es', 'lieber nicht', 'nicht',
];
// Words that may come with a no without asking for anything else.
const AFTER_NO = ['it', 'that', 'this', 'do', 'please', 'not', 'yet', 'thanks', 'es', 'das', 'mach', 'mal', 'noch', 'sein', 'lieber', 'kurz', 'a', 'minute', 'second'];

// Answers to "Send it anyway, or start a new session?": only these words, so a
// task that happens to mention a new session is not mistaken for one.
const NEW = ['new', 'fresh', 'neu', 'neue', 'neuen', 'neuer'];
const SEND = ['send', 'anyway', 'continue', 'senden', 'sende', 'schick', 'schicken', 'abschicken', 'trotzdem', 'weiter'];
const NONE = ['keine', 'kein', 'keinen'];
const AROUND = [
  ...['a', 'the', 'one', 'in', 'it', 'start', 'open', 'make', 'session', 'conversation', 'chat', 'yes', 'no', 'ok', 'okay', 'please'],
  ...['eine', 'einen', 'einer', 'ne', 'der', 'die', 'es', 'sie', 'ab', 'mit', 'starte', 'starten', 'mach', 'öffne', 'sitzung', 'unterhaltung', 'konversation', 'ja', 'nein', 'nee', 'bitte', 'lieber', 'dann', 'doch', 'einfach', 'mal'],
];

/** 'new' | 'send' | 'discard' | null (something else). */
export function heldAnswer(text, language = 'en') {
  const words = String(text ?? '').toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  const has = (list) => words.some((w) => list.includes(w));
  if (words.every((w) => [...NEW, ...SEND, ...NONE, ...AROUND].includes(w))) {
    if (has(NEW)) return has(NONE) ? 'send' : 'new';
    if (has(SEND) && !has(NONE)) return 'send';
  }
  const plain = words.length <= 3 ? confirmationAnswer(text, language) : null;
  return plain === 'yes' ? 'send' : plain === 'no' ? 'discard' : null;
}

// "Decide yourself", as an answer to a question about a task.
const YOURS = ['decide yourself', 'you decide', 'your choice', 'up to you', 'entscheide selbst', 'entscheide du', 'entscheid du', 'entscheid selbst', 'du entscheidest', 'deine entscheidung', 'such dir was aus'];

/**
 * Whether these words are nothing but an answer to a question with these
 * options: one of them, its number, or "you decide".
 */
export function picksOption(text, options) {
  const bare = (t) => String(t ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ') ?? '';
  const said = bare(text);
  if (!said) return false;
  if (YOURS.includes(said) || options.some((o) => bare(o) === said)) return true;
  const number = /^(?:(?:option|number|nummer) )?(\d)$/.exec(said);
  return Boolean(number) && Number(number[1]) >= 1 && Number(number[1]) <= options.length;
}

const any = (words) => `(?:${words.join('|')})(?= |$)`;

/**
 * 'yes' | 'no' | 'unclear' (starts like a yes, but says more) | 'instead'
 * (a no that says more: "no, run the tests first") | null (something else).
 */
export function confirmationAnswer(text, language = 'en') {
  const said = String(text ?? '')
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[^\p{L}\p{N}']+/gu, ' ')
    .trim();
  const yes = YES[language] ?? YES.en;
  const filler = FILLER[language] ?? FILLER.en;
  if (new RegExp(`^${any(NO)}`).test(said)) return new RegExp(`^(?:${any([...NO, ...filler, ...AFTER_NO])} ?)+$`).test(said) ? 'no' : 'instead';
  const onlyAgreement = new RegExp(`^(?:${any([...yes, ...filler])} ?)+$`).test(said);
  if (onlyAgreement && new RegExp(`(?:^| )${any(yes)}`).test(said)) return 'yes';
  return new RegExp(`^${any(yes)}`).test(said) ? 'unclear' : null;
}
