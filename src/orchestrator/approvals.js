// With Ultra on, Vicar answers some of what agents ask by itself. What, is
// decided here by code and not by a model: single permissions for files and
// harmless commands inside the project, commits among them. Whatever is not plainly one of those,
// or cannot be read for sure, is yours to decide.
//
// The limit of it: a test or a build runs what the project's scripts say, and
// the agent may have changed those. It could do the same in its "auto" mode.

import path from 'node:path';
import { shFolder, shQuote } from '../shell.js';

/** Files that hold secrets, steer an agent or belong to git itself. */
const TOUCHY = /(?:^|\/)(?:\.git|\.ssh|\.gnupg|\.aws|\.claude|\.codex|\.gemini|\.opencode|\.config|\.husky|\.vicar\.json|\.npmrc|\.netrc|\.pypirc|\.env[^/]*|[^/]*\.(?:pem|key|p12|pfx|jks|keystore)|id_(?:rsa|dsa|ecdsa|ed25519)[^/]*|credentials[^/]*)(?:\/|$)/i;

/** `file` as a full path when it stays inside `cwd` and is nothing touchy; else null. */
export function insidePath(file, cwd) {
  if (typeof file !== 'string' || !file || !cwd?.startsWith('/') || /[\x00-\x1f]/.test(file) || file.startsWith('~')) return null;
  const full = path.posix.resolve(cwd, file);
  if (full !== cwd && !full.startsWith(`${cwd}/`)) return null;
  return TOUCHY.test(full.slice(cwd.length)) ? null : full;
}

/** Words of a command line with nothing in it that a shell would work out; null when there is. Gives a list of commands and what joins them. */
export function readCommand(line) {
  if (typeof line !== 'string' || line.length > 2000 || /[\n\r\x00-\x08\x0b-\x1f\x7f-\uffff]/.test(line)) return null;
  const parts = [{ words: [], after: null }];
  let word = null;
  const end = () => {
    if (word !== null) parts.at(-1).words.push(word);
    word = null;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === ' ' || c === '\t') end();
    else if (c === "'" || c === '"') {
      const to = line.indexOf(c, i + 1);
      if (to < 0) return null;
      const text = line.slice(i + 1, to);
      if (c === '"' && /[$`\\!]/.test(text)) return null;
      word = (word ?? '') + text;
      i = to;
    } else if (c === '&' && line[i + 1] === '&') {
      end();
      parts.push({ words: [], after: '&&' });
      i++;
    } else if (c === '|' && line[i + 1] !== '|' && line[i + 1] !== '&') {
      end();
      parts.push({ words: [], after: '|' });
    } else if (line.startsWith('2>&1', i) && word === null && /^(?:\s|\||$)/.test(line.slice(i + 4))) i += 3;
    else if (!/[A-Za-z0-9_\-./,:=@%+^]/.test(c)) return null; // $ ` ; > < ( ) { } * ? [ ] ~ # ! \ and the rest
    else word = (word ?? '') + c;
  }
  end();
  return parts.every((p) => p.words.length && !/^\w+=/.test(p.words[0])) ? parts : null;
}

// Options that run another program, write elsewhere or read another config.
const RISKY = /^(?:--?(?:exec|exec-batch|output|config|rcfile|pre|no-verify|git-dir|work-tree|ext-diff|textconv|open-files-in-pager|toolexec|exec-path|prefix|target-dir|manifest-path|registry|require|import|loader|experimental-loader|eval|print|rulesdir|plugin|resolve-plugins-relative-to|outDir|outfile|build|modfile|overlay|vettool|o|c|C|e|p|r|f|O|x|X)(?:=.*)?|-[oOcCxX].+)$/;
const SCRIPTS = /^(?:test|tests|lint|check|typecheck|type-check|build|format|fmt|unit)(?::[\w-]+)*$/;
const DANGEROUS_SCRIPT = /deploy|publish|release|push|prod|e2e:live/i;
const script = (name) => SCRIPTS.test(name ?? '') && !DANGEROUS_SCRIPT.test(name);
const npm = (w) => (['test', 't'].includes(w[1]) ? w.slice(2) : ['run', 'run-script'].includes(w[1]) && script(w[2]) ? w.slice(3) : null);
const sub = (...names) => (w) => (names.includes(w[1]) ? w.slice(2) : null);
const rest = (w) => w.slice(1);

/** `git merge <branch>` and `git fetch` in their plain form. */
const REF = /^[A-Za-z0-9][\w./-]*$/;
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

/**
 * A command line of git's everyday work: harmless ones, and at the end maybe a
 * plain push. Gives { before, push, merge, only }: the line without the push,
 * where it goes, whether it merges, and whether git is all it runs. Null for
 * anything else.
 */
export function routineGit(line, { cwd }) {
  const parts = readCommand(line);
  if (!parts || !cwd) return null;
  const last = parts.at(-1);
  const push = last.after === '|' ? null : plainPush(last.words);
  const kept = push ? parts.slice(0, -1) : parts;
  if (push && kept.some((p) => p.words[0] === 'cd')) return null; // where would it push?
  const before = kept.map((p, i) => `${i ? ` ${p.after} ` : ''}${p.words.map(shQuote).join(' ')}`).join('');
  if (before && !harmlessCommand(before, { cwd, copy: true })) return null;
  return { before, push, merge: kept.some((p) => p.words[0] === 'git' && p.words[1] === 'merge'), only: kept.every((p) => p.words[0] === 'git' || p.words[0] === 'cd') };
}

/** program -> its arguments that still need a look, or null when this use of it is not known to be harmless */
const PROGRAMS = {
  npm,
  pnpm: npm,
  yarn: (w) => npm(w) ?? (script(w[1]) ? w.slice(2) : null),
  bun: npm,
  node: (w) => (w[1] === '--test' || w[1] === '--check' ? w.slice(2) : null),
  cargo: sub('test', 'check', 'clippy', 'build', 'fmt'),
  go: sub('test', 'vet', 'build', 'fmt'),
  pytest: rest,
  tsc: rest,
  eslint: rest,
  prettier: rest,
  make: (w) => (w.length === 2 && /^(?:test|check|lint)$/.test(w[1]) ? [] : null),
  git: (w, { copy }) => (['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'add', 'commit'].includes(w[1]) || (copy && bringsIn(w)) ? w.slice(2) : null),
  ls: rest, cat: rest, head: rest, tail: rest, wc: rest, grep: rest, rg: rest, pwd: rest, mkdir: rest,
};
/** After a pipe: only what reads its input. */
const FILTERS = new Set(['head', 'tail', 'wc', 'grep', 'cat']);

export function harmlessCommand(line, { cwd, copy = false }) {
  const parts = readCommand(line);
  if (!parts || !cwd) return false;
  let at = cwd;
  for (const { words, after } of parts) {
    if (words[0] === 'cd') {
      const to = after === '|' || words.length !== 2 ? null : inFrom(words[1], at, cwd);
      if (!to) return false;
      at = to;
      continue;
    }
    if (after === '|' && !FILTERS.has(words[0])) return false;
    const known = Object.hasOwn(PROGRAMS, words[0]) ? PROGRAMS[words[0]](words, { copy }) : null;
    if (!known) return false;
    const plain = ['grep', 'rg', 'ls', 'cat', 'head', 'tail', 'wc'].includes(words[0]);
    const message = words[0] === 'git' && words[1] === 'commit';
    for (let i = 0; i < known.length; i++) {
      const a = known[i];
      if (message && /^(?:-m|-am|--message)$/.test(a)) {
        i++; // its text is only text
        continue;
      }
      if (a === '--') continue;
      if (a.startsWith('-')) {
        // Of the plain readers short options are harmless; ripgrep's --pre runs a program.
        if (plain ? /^--(?:pre|config|hostname-bin|exclude-from|include-from|file|files0-from)|^-f/.test(a) : RISKY.test(a)) return false;
        const value = /^[^=]+=(.*)$/.exec(a)?.[1];
        if (value && /\//.test(value) && !inFrom(value, at, cwd)) return false;
        continue;
      }
      // Anything that could name a place has to be one in here. A pattern to search for may look like anything else.
      if (TOUCHY.test(a.replaceAll(':', '/'))) return false; // also HEAD:.env
      if (/^[/~]|\.\./.test(a) && !inFrom(a, at, cwd)) return false;
      if (/^[a-z][\w+.-]*:\/\//i.test(a)) return false;
    }
  }
  return true;
}

function inFrom(file, at, cwd) {
  return file.startsWith('~') ? null : insidePath(path.posix.resolve(at, file), cwd);
}

/** The files an edit or a look is about, as far as the ask names them. */
export function pathsOf(item) {
  const out = new Set(item.path ? [item.path] : []);
  // Codex asks for several files at once and names them all in the title.
  if (item.what === 'edit' && item.title && item.title !== item.path) for (const p of item.title.split(', ')) out.add(p);
  for (const m of String(item.patch ?? '').matchAll(/^(?:\+\+\+|---) (?:[ab]\/)?(\S.*)$/gm)) if (m[1] !== '/dev/null') out.add(m[1]);
  for (const m of String(item.patch ?? '').matchAll(/^Move to: (.+)$/gm)) out.add(m[1]);
  return [...out];
}

/**
 * 'ok' when Vicar may allow this once by itself, 'push' for a plain push (in a
 * job that is Vicar's own part, after the check), else 'user'.
 * @param {object} item  the ask, as the host reports it
 * @param {{ cwd: string, copy?: boolean }} place  `copy`: a copy on a branch of its own, where merges are fine, too
 */
export function judge(item, { cwd, copy = false }) {
  if (item?.kind !== 'approval' || !cwd) return 'user';
  if (item.what === 'command') {
    if (item.path && !insidePath(item.path, cwd)) return 'user';
    if (harmlessCommand(item.detail, { cwd, copy })) return 'ok';
    return routineGit(item.detail, { cwd })?.push ? 'push' : 'user';
  }
  if (item.what === 'edit' || item.what === 'read') {
    const files = pathsOf(item);
    return item.path && files.length && files.every((f) => insidePath(f, cwd)) ? 'ok' : 'user';
  }
  return 'user';
}

/** What an agent may not decide with the orchestrator alone. */
const YOURS = /\b(?:passwor[dt]|passwd|credential|secret|token|api[ -]?key|zugangsdaten|schlüssel|login|deploy|produktion|production|publish|veröffentlich\w*|release|force.?push|pull request|delete|remove all|löschen|lösche|drop|wipe|purchase|pay(?:ment)?|kauf\w*|bezahl\w*|send (?:an? )?(?:e-?mail|message)|e-?mail|sudo|ssh|root|force)\b/i;

/** Whether the orchestrator may answer this question of an agent for you. */
export const askedOfYou = (item) => item?.kind !== 'question' || YOURS.test((item.questions ?? []).flatMap((q) => [q.question, q.header, ...(q.options ?? []).flatMap((o) => [o.label, o.description])]).filter(Boolean).join('\n'));

/** Links do not lead out of the folder: looked at on the machine itself, since only it knows. */
export async function reallyInside(machine, cwd, files) {
  if (!files.length) return true;
  const script = [
    `cd ${shFolder(cwd)} 2>/dev/null || exit 3`,
    'root=$(pwd -P)',
    ...files.map((f) => `p=${shQuote(path.posix.resolve(cwd, f))}; [ ! -L "$p" ] || { echo out; exit 0; }; while [ ! -d "$p" ]; do p=\${p%/*}; [ -n "$p" ] || p=/; done; r=$(cd -P "$p" && pwd -P); case "$r/" in "$root"/*) ;; *) echo out; exit 0 ;; esac`),
    'echo in',
  ].join('\n');
  return (await machine.exec(script)).trim() === 'in';
}
