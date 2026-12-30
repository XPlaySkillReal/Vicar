// Which command lines are git's everyday work, so that `run_command` need not
// ask first (tools.js): status, add, commit, merge and the like, inside the
// project. Whatever is not plainly one of those, or cannot be read for sure,
// is yours to decide.

import path from 'node:path';
import { shQuote } from '../shell.js';

/** Files that hold secrets, steer an agent or belong to git itself. */
const TOUCHY = /(?:^|\/)(?:\.git|\.ssh|\.gnupg|\.aws|\.claude|\.codex|\.gemini|\.opencode|\.config|\.husky|\.vicar\.json|\.npmrc|\.netrc|\.pypirc|\.env[^/]*|[^/]*\.(?:pem|key|p12|pfx|jks|keystore)|id_(?:rsa|dsa|ecdsa|ed25519)[^/]*|credentials[^/]*)(?:\/|$)/i;

/** `file` as a full path when it stays inside `cwd` and is nothing touchy; else null. */
function insidePath(file, cwd) {
  if (typeof file !== 'string' || !file || !cwd?.startsWith('/') || /[\x00-\x1f]/.test(file) || file.startsWith('~')) return null;
  const full = path.posix.resolve(cwd, file);
  if (full !== cwd && !full.startsWith(`${cwd}/`)) return null;
  return TOUCHY.test(full.slice(cwd.length)) ? null : full;
}

/** Words of a command line with nothing in it that a shell would work out; null when there is. Gives a list of commands joined by &&. */
function readCommand(line) {
  if (typeof line !== 'string' || line.length > 2000 || /[\n\r\x00-\x08\x0b-\x1f\x7f-\uffff]/.test(line.replace(/(["'])(?:(?!\1)[^\n\r\x00-\x1f$`\\!])*\1/g, ''))) return null;
  const parts = [[]];
  let word = null;
  const end = () => {
    if (word !== null) parts.at(-1).push(word);
    word = null;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === ' ' || c === '\t') end();
    else if (c === "'" || c === '"') {
      const to = line.indexOf(c, i + 1);
      if (to < 0) return null;
      const text = line.slice(i + 1, to);
      if (/[\n\r]/.test(text) || (c === '"' && /[$`\\!]/.test(text))) return null;
      word = (word ?? '') + text;
      i = to;
    } else if (c === '&' && line[i + 1] === '&') {
      end();
      parts.push([]);
      i++;
    } else if (!/[A-Za-z0-9_\-./,:=@%+^]/.test(c)) return null; // $ ` ; | > < ( ) { } * ? [ ] ~ # ! \ and the rest
    else word = (word ?? '') + c;
  }
  end();
  return parts.every((w) => w.length && !/^\w+=/.test(w[0])) ? parts : null;
}

// Options that run another program, write elsewhere or read another config.
const RISKY = /^(?:--?(?:exec|output|config|no-verify|git-dir|work-tree|ext-diff|textconv|open-files-in-pager|exec-path|o|c|C|O)(?:=.*)?|-[oOcC].+)$/;
const REF = /^[A-Za-z0-9][\w./-]*$/;

/** `git merge <branch>` and `git fetch` in their plain form. */
function bringsIn([, what, ...args]) {
  if (what === 'fetch') return args.length <= 2 && (args[0] ?? 'origin') === 'origin' && args.every((a) => REF.test(a));
  if (what !== 'merge') return false;
  const options = args.filter((a) => a.startsWith('-'));
  if (options.length === 1 && args.length === 1 && options[0] === '--abort') return true;
  return options.every((a) => ['--no-edit', '--no-ff', '--ff-only', '-q'].includes(a)) && args.length > options.length && args.filter((a) => !a.startsWith('-')).every((a) => REF.test(a));
}

/** `git push` as such: to a named remote and branch at most, nothing forced, deleted or renamed. */
function plainPush([program, what, ...args]) {
  if (program !== 'git' || what !== 'push') return null;
  const names = args.filter((a) => !['-u', '--set-upstream', '-q'].includes(a));
  return names.length <= 2 && names.every((a) => REF.test(a)) ? { remote: names[0] ?? null, branch: names[1] === 'HEAD' ? null : (names[1] ?? null) } : null;
}

/** Whether these words of one git command only look, commit or merge inside of `cwd`. */
function everyday(words, at, cwd) {
  if (words[0] !== 'git') return false;
  if (!['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'add', 'commit'].includes(words[1])) return bringsIn(words);
  const args = words.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (words[1] === 'commit' && /^(?:-m|-am|--message)$/.test(a)) i++; // its text is only text
    else if (a === '--') continue;
    else if (a.startsWith('-')) {
      if (RISKY.test(a)) return false;
      const value = /^[^=]+=(.*)$/.exec(a)?.[1];
      if (value && /\//.test(value) && !insidePath(path.posix.resolve(at, value), cwd)) return false;
    } else if (TOUCHY.test(a.replaceAll(':', '/')) || /^[a-z][\w+.-]*:\/\//i.test(a) || (/^[/~]|\.\./.test(a) && (a.startsWith('~') || !insidePath(path.posix.resolve(at, a), cwd)))) return false; // also HEAD:.env
  }
  return true;
}

/**
 * A command line of git's everyday work, and at the end maybe a plain push:
 * { before, push }, the line without the push and where it goes. Null for
 * anything else.
 */
export function routineGit(line, { cwd }) {
  const parts = readCommand(line);
  if (!parts || !cwd) return null;
  const push = plainPush(parts.at(-1));
  const kept = push ? parts.slice(0, -1) : parts;
  if (push && kept.some((w) => w[0] === 'cd')) return null; // where would it push?
  let at = cwd;
  for (const words of kept) {
    if (words[0] === 'cd') {
      at = words.length === 2 ? insidePath(path.posix.resolve(at, words[1]), cwd) : null;
      if (!at || words[1].startsWith('~')) return null;
    } else if (!everyday(words, at, cwd)) return null;
  }
  return { before: kept.map((w) => w.map(shQuote).join(' ')).join(' && '), push };
}
