// What changed in a session's folder, from git: the files, the diff against
// the last commit (new files included) and the last commits. Reading is one
// thing, committing and discarding (at the end) another. It is read with
// one `sh` command on the agent's machine. Looking must not run anything the project
// brought: programs its git config could name (external diffs, text converters,
// content filters, signature checks, hooks, the file system monitor, fetching
// missing objects) stay off, submodules are not looked into, and a repository
// hidden in a folder of another one does not count.

import crypto from 'node:crypto';
import { tr } from '../../web/js/i18n.js';
import { shFolder, shQuote } from '../shell.js';

const MAX_DIFF = 400_000; // bytes
const MAX_NEW_FILES = 60;
const GIT = 'git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.quotePath=false -c color.ui=false -c log.showSignature=false -c safe.bareRepository=explicit --no-pager';
const DIFF = '--no-ext-diff --no-textconv --no-color --ignore-submodules=dirty -M';
// "$@": switches off every filter that is configured, by name (exit 6 for a
// name that cannot be passed on; a filter must never run unnoticed).
const FILTERS_OFF = [
  'set --',
  `names=$(${GIT} config --name-only --get-regexp '^filter\\..*\\.(clean|smudge|process|required)$' | sed 's/^filter\\.//; s/\\.[a-z]*$//' | sort -u)`,
  "nl=$(printf '\\n.'); nl=${nl%.}; old=$IFS; IFS=$nl; set -f",
  'for n in $names; do case "$n" in *[!A-Za-z0-9._-]*) exit 6 ;; esac; set -- "$@" -c "filter.$n.clean=" -c "filter.$n.smudge=" -c "filter.$n.process=" -c "filter.$n.required=false"; done',
  'IFS=$old; set +f',
];
const SAFE_GIT = GIT.replace('git ', 'git "$@" ');
const MARK = '\x1e'; // between the parts of the answer

const inRepo = (dir) => [`cd ${shFolder(dir)} 2>/dev/null || exit 3`, 'command -v git >/dev/null 2>&1 || exit 4', `r=$(${GIT} rev-parse --show-toplevel 2>/dev/null) && cd "$r" && [ -e .git ] || exit 5`];
const lookOnly = (dir) => ['export GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=none LC_ALL=C', ...inRepo(dir), ...FILTERS_OFF];

export function changesScript(dir, commit = null) {
  const start = lookOnly(dir);
  const mark = "printf '\\036'";
  if (commit) return [...start, `${SAFE_GIT} show ${DIFF} --format= ${commit} -- | head -c ${MAX_DIFF + 1}`, 'exit 0'].join('\n');
  return [
    ...start,
    'printf %s "$r"',
    mark,
    `${SAFE_GIT} status --porcelain=v1 -b -z --ignore-submodules=dirty`,
    mark,
    `${SAFE_GIT} log -n 10 --format='%h%x1f%ct%x1f%s' 2>/dev/null`,
    mark,
    // Before the first commit there is no HEAD: compared with nothing.
    `b=$(${GIT} rev-parse -q --verify HEAD 2>/dev/null || ${GIT} hash-object -t tree /dev/null)`,
    `{ ${SAFE_GIT} diff ${DIFF} "$b" --; ${GIT} ls-files -o --exclude-standard | head -n ${MAX_NEW_FILES} | while IFS= read -r f; do ${SAFE_GIT} diff ${DIFF} --no-index -- /dev/null "$f"; done; } | head -c ${MAX_DIFF + 1}`,
    'exit 0',
  ].join('\n');
}

const run = (machine, script, timeoutMs = 20000) => machine.exec(script, { timeoutMs });

function friendly(err, dir) {
  const code = err.exitCode ?? err.code;
  const say = (text) => Object.assign(new Error(text), { exitCode: code });
  if (code === 3) return say(tr('The folder {dir} is not there.', { dir }));
  if (code === 4) return say(tr('git is not installed on that machine.'));
  if (code === 5) return say(tr('{dir} is not in a git repository.', { dir }));
  if (code === 6) return say(tr('The git filters of this project have names Vicar cannot switch off, so it does not look at its changes.'));
  return err;
}

const cut = (diff) => (Buffer.byteLength(diff) > MAX_DIFF ? { diff: diff.slice(0, diff.lastIndexOf('\n') + 1), truncated: true } : { diff, truncated: false });

const ask = (machine, dir, script, timeout) => run(machine, script, timeout).catch((err) => Promise.reject(friendly(err, dir)));

export async function readChanges(machine, dir) {
  if (!dir) throw new Error(tr('Vicar does not know the folder of this session.'));
  const out = await ask(machine, dir, changesScript(dir));
  const [root = '', status = '', log = '', ...rest] = out.split(MARK);
  const diff = rest.join(MARK);
  const seen = crypto.createHash('sha256').update([root, status, diff].join('\0')).digest('hex').slice(0, 24);
  return { root, ...parseStatus(status), commits: parseLog(log), ...cut(diff), seen };
}

export async function readCommit(machine, dir, commit) {
  if (!/^[0-9a-f]{4,64}$/.test(commit)) throw new Error('Not a commit.');
  return cut(await ask(machine, dir, changesScript(dir, commit)));
}

/** `git status --porcelain=v1 -b -z` */
export function parseStatus(text) {
  const parts = text.split('\0');
  const files = [];
  let branch = null;
  let ahead = 0;
  let behind = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.startsWith('## ')) {
      branch = p.slice(3).replace(/^No commits yet on /, '').replace(/\.\.\..*$/, '').replace(/ \[.*\]$/, '');
      ahead = Number(/\bahead (\d+)/.exec(p)?.[1] ?? 0);
      behind = Number(/\bbehind (\d+)/.exec(p)?.[1] ?? 0);
    } else if (p.length > 3) {
      const state = p.slice(0, 2);
      const file = { state: state === '??' ? 'new' : /D/.test(state) ? 'deleted' : /R/.test(state) ? 'renamed' : /A/.test(state) ? 'new' : /U/.test(state) ? 'conflict' : 'changed', path: p.slice(3) };
      if (/[RC]/.test(state)) file.from = parts[++i];
      files.push(file);
    }
  }
  return { branch, ahead, behind, files };
}

function parseLog(text) {
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\x1f'))
    .map(([hash, at, ...subject]) => ({ hash, at: Number(at) * 1000, subject: subject.join(' ') }));
}

// --- what you do with them ------------------------------------------------------
// Both are your own click after a look at the diff. They run the project's git
// as you would, hooks and filters included: a commit without them could be a
// broken one. `seen` is the state you were shown; is it another one by now,
// nothing happens.

/** What you were shown, if it is still what is there. */
async function stillThere(machine, dir, seen) {
  const now = await readChanges(machine, dir);
  if (now.seen !== seen) throw Object.assign(new Error(tr('Something changed there meanwhile. Look at it again first.')), { code: 'moved' });
  return now;
}

/** Run `command` in the repository and give what it said; throws that when it failed. */
async function act(machine, dir, command, timeout = 120_000) {
  const out = await ask(machine, dir, ['export GIT_TERMINAL_PROMPT=0 GIT_EDITOR=true GIT_LITERAL_PATHSPECS=1', ...inRepo(dir), `out=$( { ${command}; } 2>&1 </dev/null ); code=$?`, `printf '%s\\036%s' "$out" "$code"`].join('\n'), timeout);
  const at = out.lastIndexOf(MARK);
  const said = out.slice(0, at).trim();
  if (out.slice(at + 1).trim() !== '0') throw new Error(said.slice(-600) || tr('git did not say what went wrong.'));
  return said;
}

/** Everything that changed, as one commit. */
export async function commitChanges(machine, dir, { message, seen }) {
  const text = String(message ?? '').trim();
  if (!text) throw new Error(tr('Say in a few words what the commit does.'));
  const now = await stillThere(machine, dir, seen);
  if (!now.files.length) throw new Error(tr('Nothing changed since the last commit.'));
  if (now.files.some((f) => f.state === 'conflict')) throw new Error(tr('There are conflicts to solve first.'));
  await act(machine, dir, `git add -A && git commit -q -m ${shQuote(text)}`);
  return { ok: true };
}

/** One file back to the last commit. What was in it goes to the git stash, so it can be had back. */
export async function discardFile(machine, dir, { path, seen }) {
  const now = await stillThere(machine, dir, seen);
  const name = String(path ?? '');
  const file = now.files.find((f) => f.path === name || (f.path.endsWith('/') && name.startsWith(f.path) && !name.split('/').includes('..')));
  if (!file) throw new Error(tr('That file has no changes.'));
  if (file.state === 'conflict') throw new Error(tr('There are conflicts to solve first.'));
  const paths = [name, file.from].filter(Boolean).map(shQuote).join(' ');
  // A renamed one is taken out of the index first: git cannot stash a name it no longer has there.
  await act(machine, dir, `${file.from ? `git reset -q -- ${paths} && ` : ''}git stash push -q -u -m ${shQuote(`Vicar: discarded ${name}`)} -- ${paths}`);
  return { ok: true };
}

// --- a state of the files, and what led to it (orchestrator/gate.js) -----------------

/** The files as they are now, new ones included, as a tree of git; null where there is no repository. Nothing of the project's own index is touched. */
export async function snapshot(machine, dir) {
  try {
    const out = await ask(
      machine,
      dir,
      [
        ...lookOnly(dir),
        `own=$(mktemp) || exit 7; trap 'rm -f "$own" "$own.lock"' EXIT`,
        // With its time (-p): by it git knows which files may have changed in the same second unnoticed, and reads those.
        `cp -p "$(${GIT} rev-parse --git-path index)" "$own" 2>/dev/null || rm -f "$own"`,
        `GIT_INDEX_FILE=$own ${SAFE_GIT} add -A -- . >/dev/null 2>&1 || exit 7`,
        `tree=$(GIT_INDEX_FILE=$own ${GIT} write-tree) || exit 7`,
        `printf '%s\\036%s\\036%s\\036%s\\036%s' "$r" "$(${GIT} rev-parse -q --verify HEAD)" "$(${GIT} symbolic-ref --short -q HEAD)" "$tree" "$(${GIT} rev-parse -q --verify 'HEAD^{tree}')"`,
      ].join('\n'),
      60_000,
    );
    const [root, head, branch, tree, headTree] = out.split(MARK);
    return { root, head: head || null, branch: branch || null, tree, clean: tree === headTree };
  } catch (err) {
    if (err.exitCode === 4 || err.exitCode === 5) return null;
    throw err;
  }
}

export const sameStamp = (a, b) => (a?.head ?? null) === (b?.head ?? null) && (a?.tree ?? null) === (b?.tree ?? null);

const HASH = /^[0-9a-f]{40,64}$/;

/**
 * What the work in `dir` changed up to the state `now` (snapshot): { base, files: [{ path, state, add, del }], diff, truncated }.
 * It began where it left the first of `from` that is there: a branch or commit;
 * none of them: only what is not committed.
 */
export async function readWork(machine, dir, now, from, { context = 3 } = {}) {
  if (!HASH.test(now.tree) || !HASH.test(now.head)) throw new Error('Not a state of the project.');
  const out = await ask(
    machine,
    dir,
    [
      ...lookOnly(dir),
      `b=; for f in ${from.map(shQuote).join(' ')} ${now.head}; do [ -n "$b" ] || b=$(${GIT} merge-base "$f" ${now.head} 2>/dev/null); done`,
      '[ -n "$b" ] || exit 7',
      'printf %s "$b"',
      ...['--no-renames --name-status -z', '--no-renames --numstat -z'].map((how) => `printf '\\036'; ${SAFE_GIT} diff ${DIFF} ${how} "$b" ${now.tree} --`),
      `printf '\\036'; ${SAFE_GIT} diff ${DIFF} -U${Number(context)} "$b" ${now.tree} -- | head -c ${MAX_DIFF + 1}`,
      'exit 0',
    ].join('\n'),
    60_000,
  );
  const [base, names, counts, ...rest] = out.split(MARK);
  const count = new Map(counts.split('\0').filter(Boolean).map((l) => l.split('\t')).map(([add, del, ...p]) => [p.join('\t'), { add: Number(add) || 0, del: Number(del) || 0 }]));
  const parts = names.split('\0');
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ state: { A: 'new', D: 'deleted' }[parts[i][0]] ?? 'changed', path: parts[i + 1], ...count.get(parts[i + 1]) });
  return { base, files, ...cut(rest.join(MARK)) };
}

// --- for worktrees.js and overlap.js -------------------------------------------------

export { act as inGit, ask as askGit, inRepo, lookOnly, GIT, SAFE_GIT, MARK };
