// German numbers written out, for a voice that cannot read digits: "12,50 €"
// becomes "zwölf Euro fünfzig", "18:30 Uhr" "achtzehn Uhr dreißig".

const ONES = ['null', 'eins', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben', 'acht', 'neun', 'zehn', 'elf', 'zwölf', 'dreizehn', 'vierzehn', 'fünfzehn', 'sechzehn', 'siebzehn', 'achtzehn', 'neunzehn'];
const TENS = ['', '', 'zwanzig', 'dreißig', 'vierzig', 'fünfzig', 'sechzig', 'siebzig', 'achtzig', 'neunzig'];
const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];

/** 1 as part of a longer number: "einhundert", "einundzwanzig". */
const joined = (n) => (n === 1 ? 'ein' : below1000(n));

function below1000(n) {
  if (n < 20) return ONES[n];
  if (n < 100) return (n % 10 ? `${joined(n % 10)}und` : '') + TENS[Math.floor(n / 10)];
  return `${joined(Math.floor(n / 100))}hundert${n % 100 ? below1000(n % 100) : ''}`;
}

/** A whole number from 0 up to below a billion (10^12) in words. */
export function germanNumber(n) {
  if (n < 1000) return below1000(n);
  if (n < 1e6) return `${joined(Math.floor(n / 1000))}tausend${n % 1000 ? below1000(n % 1000) : ''}`;
  const [size, one, many] = n < 1e9 ? [1e6, 'eine Million', 'Millionen'] : [1e9, 'eine Milliarde', 'Milliarden'];
  const count = Math.floor(n / size);
  return (count === 1 ? one : `${below1000(count)} ${many}`) + (n % size ? ` ${germanNumber(n % size)}` : '');
}

const digits = (s) => [...s].map((d) => ONES[d]).join(' ');

/** Digits as they are read: ids and numbers with a leading zero one by one. */
function whole(s) {
  if (s.length > 12 || /^0\d/.test(s)) return digits(s);
  return germanNumber(Number(s));
}

function year(s) {
  const n = Number(s);
  return n >= 1100 && n < 2000 ? `${below1000(Math.floor(n / 100))}hundert${n % 100 ? below1000(n % 100) : ''}` : germanNumber(n);
}

function ordinal(n) {
  return { 1: 'erst', 3: 'dritt', 7: 'siebt', 8: 'acht' }[n] ?? `${germanNumber(n)}${n < 20 ? 't' : 'st'}`;
}

/** "am 3. Mai" → "am dritten Mai", "3. Mai" → "dritter Mai". */
const day = (before, d) => `${before ?? ''}${ordinal(Number(d))}${/\b(?:am|vom|zum|dem|den|bis|ab|seit)\s$/i.test(before ?? '') ? 'en' : 'er'}`;

const BEFORE = String.raw`(\b(?:am|vom|zum|dem|den|bis|ab|seit)\s)?`;
const DATE = new RegExp(String.raw`${BEFORE}\b(0?[1-9]|[12]\d|3[01])\.\s?(0?[1-9]|1[0-2])\.(?:\s?(\d{4})\b)?`, 'gi');
const DAY = new RegExp(String.raw`${BEFORE}\b(0?[1-9]|[12]\d|3[01])\.\s(?=(?:${MONTHS.join('|')})\b)`, 'gi');

/** "eine Datei", "ein Test": by the noun's ending, right for the common ones. */
const one = (noun) => (/(?:e|ei|ung|heit|keit|ion|tät)$/.test(noun) ? 'eine' : 'ein');

/** All numbers in a German text as words. */
export function spellOutGermanNumbers(text) {
  return String(text)
    .replace(DATE, (_m, before, d, m, y) => `${day(before, d)} ${MONTHS[m - 1]}${y ? ` ${year(y)}` : ''}`)
    .replace(DAY, (_m, before, d) => `${day(before, d)} `)
    .replace(/\b([01]?\d|2[0-4]):([0-5]\d)(?::[0-5]\d)?(?:\s?Uhr\b)?/g, (_m, h, min) => `${Number(h) === 1 ? 'ein' : whole(String(Number(h)))} Uhr${Number(min) ? ` ${germanNumber(Number(min))}` : ''}`)
    .replace(/(?<![\d.,])(\d{1,3})((?:\.\d{3})+)(?![\d.]*\d)/g, (_m, a, b) => a + b.replaceAll('.', '')) // 1.250 → 1250
    .replace(/€\s?(\d+(?:,\d+)?)/g, '$1 €')
    .replace(/(\d+),(\d\d)\s?(?:€|Euro\b|EUR\b)/g, (_m, e, c) => `${Number(e) === 1 ? 'ein' : whole(e)} Euro${Number(c) ? ` ${germanNumber(Number(c))}` : ''}`)
    .replace(/\s?€/g, ' Euro')
    .replace(/\s?%/g, ' Prozent')
    .replace(/(\d)\s?[-–]\s?(?=\d)/g, '$1 bis ')
    .replace(/(\d)\/(?=\d)/g, '$1 von ')
    .replace(/(^|[\s(])[-−](?=\d)/g, '$1minus ')
    .replace(/(\d+)[,.](\d+)/g, (m, a, b) => (m.includes(',') ? `${whole(a)} Komma ${digits(b)}` : `${whole(a)} Punkt ${whole(b)}`))
    .replace(/\b(\d+)[x×](?![\p{L}\d])/gu, (_m, n) => (n === '1' ? 'einmal' : `${whole(n)}mal`))
    .replace(/\b1 (?=((?!Punkt\b)\p{Lu}[\p{L}-]*))/gu, (_m, noun) => `${one(noun)} `)
    .replace(/\b1[1-9]\d\d\b(?!\s\p{Lu})/gu, year)
    .replace(/(\p{L})?(\d+)(?=(\p{L})?)/gu, (_m, before, n, after) => `${before ? `${before} ` : ''}${whole(n)}${after ? ' ' : ''}`);
}
