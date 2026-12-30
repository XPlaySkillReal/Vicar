// Does something private go out with a push? Looks at every commit that would
// leave, not only at the outcome: what one commit adds and the next one takes
// away is in the history all the same.
//
// Always: credentials and files that hold them. For a repository that is not
// known to be private also addresses, names and paths of this machine, private
// IP addresses and e-mail addresses. What the remote already has is no news.
// A search with patterns finds what looks like something; it proves nothing.

import crypto from 'node:crypto';
import { GIT, SAFE_GIT, askGit, lookOnly } from './changes.js';
import { shQuote } from '../shell.js';
import { tr } from '../../web/js/i18n.js';

const MAX_BYTES = 6 << 20;
const MAX_SHOWN = 12;

const CREDENTIALS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI, Anthropic
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[\w-]{16,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  /\bAIza[\w-]{30,}/g,
  /\bA(?:KIA|SIA)[0-9A-Z]{16}\b/g,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,}/g,
  /\b[rs]k_live_[A-Za-z0-9]{16,}/g,
  /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/g,
  /\bhttps:\/\/(?:discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com\/services)\/[\w/-]{20,}/g,
];
const URL_PASSWORD = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"'`]*:([^\s/@"'`]{3,})@/gi;
const ASSIGNED = /(?:pass(?:word|wd|phrase)?|passwort|pwd|secret|token|credentials?|(?:api|access|private|auth)[_-]?key)["']?\s*(?::|=|=>)\s*(?:"([^"\s]{10,})"|'([^'\s]{10,})'|([^\s"'`(){}[\];,<>$]{16,})\s*$)/gi;
const PLACEHOLDER = /example|change.?me|placeholder|your|xxx|\*\*\*|\.\.\.|…|dummy|fake|sample|test|geheim|password|passwort|secret|token|\$\{|\$\(|<|process\.env|%s|^\$/i;
const SECRET_FILE = /(?:^|\/)(?:\.env(?!\.(?:example|sample|template|dist)$)[^/]*|[^/]*\.(?:pem|p12|pfx|jks|keystore|kdbx|sqlite3?|db)|id_(?:rsa|dsa|ecdsa|ed25519)|key\.properties|\.netrc|\.pgpass|credentials(?:\.json)?)$/i;
const EMAIL = /[\w.+-]+@(?:[a-z0-9-]+\.)+[a-z]{2,24}\b/gi;
const NO_EMAIL = /^git@|no-?reply|@(?:[\w-]+\.)*(?:example\.\w+|\w+\.example|localhost)$|\.(?:example|test|invalid|local|localhost|png|jpe?g|gif|svg|webp|avif|ico|js|mjs|ts|css|json|service|timer|target)$/i;
const IP = /(?<![\d.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?![\d.])/g;
const USUAL_NET = /^(?:192\.168\.0|10\.0\.0)\./; // what every manual writes
const HOME = /(?<![\w.])(?:\/(?:home|Users)\/([\w.-]+)|\/root\/(?!\.)[\w-][\w.-]*|[A-Z]:\\Users\\([\w.-]+))/g;
const NOBODY = /^(?:me|you|user|username|name|someone|example|runner|node|app|ubuntu|vscode|dev|alice|bob|jane|john|shared)$/i;

/** Whether a file of that name usually holds secrets or data. */
export const holdsSecrets = (file) => SECRET_FILE.test(file);

const entropy = (s) => {
  const n = new Map();
  for (const c of s) n.set(c, (n.get(c) ?? 0) + 1);
  return -[...n.values()].reduce((sum, k) => sum + (k / s.length) * Math.log2(k / s.length), 0);
};
const looksRandom = (v) => !PLACEHOLDER.test(v) && /\d/.test(v) && /[a-z]/i.test(v) && entropy(v) >= 3;

/**
 * What in one line is private: [{ kind, value }].
 * @param {object} [o]
 * @param {boolean} [o.open]  the repository may be read by anybody
 * @param {{ ips?: string[], home?: string, hosts?: string[] }} [o.here]  the machine itself
 */
export function findPrivate(text, { open = true, here = {} } = {}) {
  const out = [];
  const add = (kind, value) => out.push({ kind, value });
  for (const re of CREDENTIALS) for (const m of text.matchAll(re)) add('credential', m[0]);
  for (const m of text.matchAll(URL_PASSWORD)) if (!PLACEHOLDER.test(m[1]) && !/^pass$/i.test(m[1])) add('credential', m[1]);
  for (const m of text.matchAll(ASSIGNED)) {
    const v = m[1] ?? m[2] ?? m[3];
    if (looksRandom(v)) add('credential', v);
  }
  if (!open) return out;
  for (const m of text.matchAll(EMAIL)) if (!NO_EMAIL.test(m[0])) add('email', m[0]);
  const nets = (here.ips ?? []).map((ip) => ip.replace(/\d+$/, ''));
  for (const [ip] of text.matchAll(IP)) if (nets.some((n) => ip.startsWith(n)) || !USUAL_NET.test(ip)) add('address', ip);
  for (const m of text.matchAll(HOME)) if (!NOBODY.test(m[1] ?? m[2] ?? '')) add('path', m[0]);
  if (here.home && here.home.length > 5 && text.includes(`${here.home}/`)) add('path', here.home);
  for (const h of here.hosts ?? []) if (new RegExp(`(?<![\\w.-])${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(text)) add('host', h);
  return out;
}

/** A host name that says something: "development" or "server" could be any word. */
const telling = (h) => h.length > 4 && /[\d.-]/.test(h) && !/^(?:localhost|ip6-)/.test(h) && !/^[\d.]+$/.test(h);

/** `git log -p --cc` with a mark before every commit -> [{ hash, emails, message, lines: [{ file, text }], binary: [file] }] */
export function readLog(out, mark) {
  return out.split(`${mark}\x1f`).slice(1).map((part) => {
    const [hash, author, committer, message, ...rest] = part.split('\x1f');
    const commit = { hash, emails: [author, committer], message, lines: [], files: new Set(), binary: [] };
    let file = '';
    let columns = 0; // 0: in the head of a file, whose "+++" is no line of it
    for (const l of rest.join('\x1f').split('\n')) {
      if (l.startsWith('diff --')) columns = 0;
      const hunk = /^(@@+) /.exec(l);
      if (hunk) columns = hunk[1].length - 1;
      else if (!columns) {
        const name = /^\+\+\+ "?(?:b\/)?(.*?)"?\t?$/.exec(l)?.[1];
        const bin = /^Binary files .* and "?(?:b\/)?(.*?)"? differ$/.exec(l)?.[1];
        if (name && name !== '/dev/null') commit.files.add((file = name));
        if (bin && bin !== '/dev/null') {
          commit.files.add(bin);
          commit.binary.push(bin);
        }
      } else if (l.slice(0, columns).includes('+')) commit.lines.push({ file, text: l.slice(columns) });
    }
    return commit;
  });
}

const KINDS = { credential: 'credentials', email: 'e-mail address', address: 'address in a private network', path: 'path of a computer', host: 'name of this computer', file: 'file that holds secrets or data' };
const shown = ({ kind, value }) => (kind === 'credential' ? `${value.slice(0, 4)}…` : value);

/**
 * Everything on the way from `head` to `remote`: { findings: [text], unread: [text] }.
 * `unread`: what cannot be looked into. Neither is empty talk: not looked at is not clean.
 */
export async function scanOutgoing(machine, dir, { head, remote, ref = null, open }) {
  const mark = crypto.randomBytes(12).toString('hex'); // nobody can write it into a file beforehand
  const range = `${head} --not --remotes=${shQuote(remote)}`;
  const part = `printf '%s' ${mark}-part`;
  const out = await askGit(
    machine,
    dir,
    [
      ...lookOnly(dir),
      '{ uname -n; hostname -f; } 2>/dev/null',
      part,
      'hostname -I 2>/dev/null',
      part,
      'printf %s "$HOME"',
      part,
      `${GIT} log --format='%ae%n%ce' --remotes=${shQuote(remote)} | sort -u`,
      part,
      `${SAFE_GIT} log --format='${mark}%x1f%H%x1f%ae%x1f%ce%x1f%B%x1f' -p --cc -U0 --no-ext-diff --no-textconv --no-color --no-renames ${range} -- | head -c ${MAX_BYTES + 1}`,
      'exit 0',
    ].join('\n'),
    120_000,
  );
  const [names, ips, home, known, log = ''] = out.split(`${mark}-part`);
  const here = { hosts: [...new Set(names.toLowerCase().split(/\s+/).filter(telling))], ips: ips.split(/\s+/).filter((x) => /^[\d.]+$/.test(x)), home };
  const emails = new Set(known.split('\n'));
  const found = new Map(); // kind and value -> where first
  const unread = [];
  const note = (f, where) => found.has(`${f.kind} ${f.value}`) || found.set(`${f.kind} ${f.value}`, { ...f, where });
  if (Buffer.byteLength(log) > MAX_BYTES) unread.push(tr('It is too much to look through.'));
  for (const c of readLog(log, mark)) {
    const at = c.hash.slice(0, 8);
    if (open) for (const e of c.emails) if (e && !emails.has(e) && !/no-?reply/i.test(e)) note({ kind: 'email', value: e }, tr('author of {commit}', { commit: at }));
    for (const f of findPrivate(c.message, { open, here })) note(f, tr('message of {commit}', { commit: at }));
    for (const f of c.files) if (SECRET_FILE.test(f)) note({ kind: 'file', value: f }, at);
    for (const f of c.binary) unread.push(tr('{file} is no text ({commit})', { file: f, commit: at }));
    for (const l of c.lines) for (const f of findPrivate(l.text, { open, here })) note(f, `${l.file}, ${at}`);
  }
  let list = [...found.values()];
  if (ref && list.length && list.length <= 60) {
    // What stands there already does not get out with this push.
    const old = await askGit(machine, dir, [...lookOnly(dir), ...list.map((f, i) => (f.kind === 'file' ? `[ -z "$(${GIT} ls-tree ${shQuote(ref)} -- ${shQuote(f.value)})" ] || echo ${i}` : `! ${GIT} grep -qIF -e ${shQuote(f.value)} ${shQuote(ref)} -- || echo ${i}`)), 'exit 0'].join('\n'), 60_000);
    const there = new Set(old.split('\n').filter(Boolean).map(Number));
    list = list.filter((_f, i) => !there.has(i));
  }
  const cut = (texts) => (texts.length > MAX_SHOWN ? [...texts.slice(0, MAX_SHOWN), tr('and {n} more', { n: texts.length - MAX_SHOWN })] : texts);
  return { findings: cut(list.map((f) => `${tr(KINDS[f.kind])}: ${shown(f)} (${f.where})`)), unread: cut([...new Set(unread)]) };
}
