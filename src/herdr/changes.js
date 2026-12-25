// What changed in a session's folder, from git: the files, the diff against
// the last commit (new files included) and the last commits. Read only, with
// one `sh` command on the agent's machine: here directly, elsewhere over
// Vicar's own SSH connection. Looking must not run anything the project
// brought: programs its git config could name (external diffs, text converters,
// content filters, signature checks, hooks, the file system monitor, fetching
// missing objects) stay off, submodules are not looked into, and a repository
// hidden in a folder of another one does not count.

import { execFile } from 'node:child_process';
import { tr } from '../../web/js/i18n.js';
import { shQuote, shWrap } from '../shell.js';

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

export function changesScript(dir, commit = null) {
  // "~" is for the shell on that machine to resolve.
  const folder = /^~(?=\/|$)/.test(dir) ? `"$HOME"${shQuote(dir.slice(1))}` : shQuote(dir);
  const start = ['export GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=none LC_ALL=C', `cd ${folder} 2>/dev/null || exit 3`, 'command -v git >/dev/null 2>&1 || exit 4', `r=$(${GIT} rev-parse --show-toplevel 2>/dev/null) && cd "$r" && [ -e .git ] || exit 5`, ...FILTERS_OFF];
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

function run(machine, script) {
  if (machine.def?.kind === 'ssh' && machine.transport?.exec) return machine.transport.exec(shWrap(script), 20000);
  if (machine.def?.kind !== 'local') throw new Error(tr("Changes can be shown for this computer and machines connected with Vicar's built-in SSH."));
  return new Promise((resolve, reject) => {
    execFile('sh', ['-c', script], { timeout: 20000, maxBuffer: 8 << 20 }, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

function friendly(err, dir) {
  const code = err.exitCode ?? err.code;
  if (code === 3) return new Error(tr('The folder {dir} is not there.', { dir }));
  if (code === 4) return new Error(tr('git is not installed on that machine.'));
  if (code === 5) return new Error(tr('{dir} is not in a git repository.', { dir }));
  if (code === 6) return new Error(tr('The git filters of this project have names Vicar cannot switch off, so it does not look at its changes.'));
  return err;
}

const cut = (diff) => (Buffer.byteLength(diff) > MAX_DIFF ? { diff: diff.slice(0, diff.lastIndexOf('\n') + 1), truncated: true } : { diff, truncated: false });

export async function readChanges(machine, dir) {
  if (!dir) throw new Error(tr('Vicar does not know the folder of this session.'));
  const out = await Promise.resolve().then(() => run(machine, changesScript(dir))).catch((err) => Promise.reject(friendly(err, dir)));
  const [root = '', status = '', log = '', ...rest] = out.split(MARK);
  return { root, ...parseStatus(status), commits: parseLog(log), ...cut(rest.join(MARK)) };
}

export async function readCommit(machine, dir, commit) {
  if (!/^[0-9a-f]{4,64}$/.test(commit)) throw new Error('Not a commit.');
  return cut(await Promise.resolve().then(() => run(machine, changesScript(dir, commit))).catch((err) => Promise.reject(friendly(err, dir))));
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
