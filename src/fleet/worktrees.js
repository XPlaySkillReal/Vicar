// A copy of the project for one session: a git worktree with a branch of its
// own, next to the project (shop -> shop-worktrees/<name>, branch vicar/<name>),
// so that agents working at the same time do not get in each other's way.
//
// Vicar only ever takes away worktrees it made, and only when nothing is lost:
// git refuses one with changes that are not committed, and a branch stays
// until its commits are part of the project's current branch.

import { EventEmitter } from 'node:events';
import { paths, readKept, writeFileAtomic } from '../config.js';
import { GIT, MARK, SAFE_GIT, askGit, inGit, inRepo, lookOnly } from './changes.js';
import { shQuote } from '../shell.js';
import { tr } from '../../web/js/i18n.js';
import { logger } from '../log.js';

const log = logger('worktrees');

const inside = (cwd, dir) => cwd === dir || String(cwd ?? '').startsWith(`${dir}/`);

export class Worktrees extends EventEmitter {
  constructor(file = paths.worktrees) {
    super();
    this.file = file;
    this.items = readKept(file, [], Array.isArray); // { machineId, root, path, branch, base, from }: `from` is the branch it was made from
  }

  save() {
    writeFileAtomic(this.file, JSON.stringify(this.items, null, 1));
  }

  /** The worktree a folder is in, if Vicar made it. */
  of(machineId, cwd) {
    return this.items.find((w) => w.machineId === machineId && inside(cwd, w.path)) ?? null;
  }

  /** Make one from the project `cwd` is in. `cwd` in the answer is the same folder in the copy. */
  async create(machine, cwd, name) {
    const out = await askGit(
      machine,
      cwd,
      [
        'export GIT_TERMINAL_PROMPT=0 LC_ALL=C',
        ...inRepo(cwd).slice(0, 2),
        `at=$(${GIT} rev-parse --show-prefix 2>/dev/null) || exit 5`,
        ...inRepo('.').slice(2),
        // From inside a worktree, still next to the project itself.
        `main=$(${GIT} worktree list --porcelain | sed -n '1s/^worktree //p')`,
        `base=$(${GIT} rev-parse -q --verify HEAD) || { printf 'fail\\036%s' "nocommit"; exit 0; }`,
        `from=$(${GIT} symbolic-ref --short -q HEAD)`,
        `n=${shQuote(name)}; i=1`,
        `while [ -e "$main-worktrees/$n" ] || ${GIT} show-ref -q --verify "refs/heads/vicar/$n"; do i=$((i+1)); n=${shQuote(name)}-$i; done`,
        `dirty=$(${GIT} status --porcelain --ignore-submodules=dirty | head -n 1)`,
        `if err=$(git worktree add -q -b "vicar/$n" "$main-worktrees/$n" "$base" 2>&1 </dev/null); then`,
        '  p="$main-worktrees/$n"; d="$p/$at"; [ -d "$d" ] || d="$p"',
        `  printf 'ok\\036%s\\036%s\\036%s\\036%s\\036%s\\036%s\\036%s' "$main" "$p" "\${d%/}" "vicar/$n" "$base" "\${dirty:+1}" "$from"`,
        `else printf 'fail\\036%s' "$err"; fi`,
      ].join('\n'),
      120_000,
    );
    const [state, root, path, dir, branch, base, dirty, from] = out.split(MARK);
    if (state !== 'ok') throw new Error(root === 'nocommit' ? tr('A copy needs at least one commit in the project.') : tr('git could not make the copy: {error}', { error: String(root ?? '').trim().slice(-400) }));
    this.items = this.items.filter((w) => w.machineId !== machine.id || w.path !== path);
    const item = { machineId: machine.id, root, path, branch, base, ...(from ? { from } : {}) };
    this.items.push(item);
    this.save();
    log.info(`${path} on ${machine.label}, branch ${branch}`);
    return { ...item, cwd: dir, dirty: Boolean(dirty) };
  }

  /** What is in it that the project does not have yet: { dirty, commits }, or null when it is gone. */
  async look(machine, w) {
    try {
      const out = await askGit(machine, w.path, [...lookOnly(w.path), `${SAFE_GIT} status --porcelain --ignore-submodules=dirty | head -n 1`, `printf '\\036'`, `${GIT} rev-list --count ${shQuote(w.base)}..HEAD`, 'exit 0'].join('\n'));
      const [dirty, commits] = out.split(MARK);
      return { dirty: Boolean(dirty.trim()), commits: Number(commits) || 0 };
    } catch (err) {
      if (err.exitCode === 3) return null;
      throw err;
    }
  }

  /**
   * Take it away if nothing gets lost. Gives { removed, branch: 'gone' | 'kept', why? }.
   */
  async remove(machine, w) {
    try {
      await inGit(machine, w.root, `git worktree remove ${shQuote(w.path)}`);
    } catch (err) {
      return { path: w.path, removed: false, branch: 'kept', name: w.branch, why: err.message };
    }
    this.items = this.items.filter((x) => x !== w);
    this.save();
    const gone = await inGit(machine, w.root, `git branch -d ${shQuote(w.branch)}`).then(() => true, () => false);
    return { path: w.path, removed: true, branch: gone ? 'gone' : 'kept', name: w.branch };
  }
}

/** What became of a session's copy, in a sentence for you. */
export function worktreeNote(r) {
  if (!r) return '';
  if (!r.removed) return tr('Its copy of the project stays, so that nothing in it is lost: {path} (branch {branch}).', { path: r.path, branch: r.name });
  return r.branch === 'gone' ? tr('Its copy of the project is removed.') : tr('Its copy of the project is removed; its commits are on the branch {branch}.', { branch: r.name });
}
