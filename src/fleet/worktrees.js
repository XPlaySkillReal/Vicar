// A copy of the project for one session: a git worktree with a branch of its
// own, next to the project (shop -> shop-worktrees/<name>, branch vicar/<name>),
// so that agents working at the same time do not get in each other's way.
//
// Vicar only ever takes away worktrees it made, and only when nothing is lost:
// git refuses one with changes that are not committed, and a branch stays
// until its commits are part of the project's current branch. Those nobody
// needs any more it cleans up by itself (clean).

import { EventEmitter } from 'node:events';
import { paths, readKept, writeFileAtomic } from '../config.js';
import { GIT, MARK, SAFE_GIT, askGit, inGit, inRepo, lookOnly } from './changes.js';
import { shQuote } from '../shell.js';
import { tr } from '../../web/js/i18n.js';
import { logger } from '../log.js';

const log = logger('worktrees');

const CLEAN_MS = 10 * 60_000;
const REST_MS = 60 * 60_000; // so long nothing happened in a copy before it is cleaned up
/** Ignored files a tool makes again. Any other could be the only one. */
const REBUILT = ['node_modules', 'dist', 'build', 'target', 'out', 'coverage', 'venv', '.venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.vite', '.gradle', '.dart_tool', '.cache', '.vicar', '.DS_Store'];

export const inside = (cwd, dir) => cwd === dir || String(cwd ?? '').startsWith(`${dir}/`);

export class Worktrees extends EventEmitter {
  constructor(file = paths.worktrees) {
    super();
    this.file = file;
    this.items = readKept(file, [], Array.isArray); // { machineId, root, path, branch, base, from, at, keep?, gone? }: `from` is the branch it was made from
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
    if (state !== 'ok') throw Object.assign(new Error(root === 'nocommit' ? tr('A copy needs at least one commit in the project.') : tr('git could not make the copy: {error}', { error: String(root ?? '').trim().slice(-400) })), root === 'nocommit' ? { code: root } : {});
    this.items = this.items.filter((w) => w.machineId !== machine.id || w.path !== path);
    const item = { machineId: machine.id, root, path, branch, base, at: Date.now(), ...(from ? { from } : {}) };
    this.items.push(item);
    this.save();
    log.info(`${path} on ${machine.label}, branch ${branch}`);
    return { ...item, cwd: dir, dirty: Boolean(dirty) };
  }

  /**
   * What is in it that the project does not have yet: { dirty, commits, merged, ref, tip },
   * or null when it is gone. `dirty` is what would be lost with the folder: changes that
   * are not committed, commits on no branch, and ignored files that are neither made by a
   * tool nor the same in the project.
   */
  async look(machine, w) {
    try {
      const out = await askGit(
        machine,
        w.path,
        [
          ...lookOnly(w.path),
          `main=${shQuote(w.root)}`,
          `${SAFE_GIT} status --porcelain --untracked-files=normal --ignore-submodules=dirty | head -n 1`,
          `[ -n "$(${GIT} for-each-ref --contains HEAD --count=1 refs/heads refs/remotes)" ] || echo commits`,
          `${GIT} ls-files -o -i --exclude-standard --directory | while IFS= read -r f; do`,
          `  case "/$f" in ${REBUILT.map((n) => `*/${n}|*/${n}/*`).join('|')}|*.pyc) continue ;; esac`,
          '  [ -L "$f" ] || { [ -f "$f" ] && cmp -s "./$f" "$main/$f"; } || { printf \'%s\\n\' "$f"; break; }',
          'done',
          "printf '\\036'",
          `${GIT} rev-list --count ${shQuote(w.base)}..HEAD`,
          "printf '\\036'",
          `tip=$(${GIT} rev-parse HEAD); ref=$(${GIT} symbolic-ref -q --short HEAD)`,
          `for b in "$(${GIT} -C "$main" rev-parse -q --verify HEAD)" refs/remotes/origin/HEAD refs/heads/main refs/heads/master ${w.from ? shQuote(`refs/heads/${w.from}`) : ''}; do`,
          `  [ -n "$b" ] && b=$(${GIT} rev-parse -q --verify "$b^{commit}") || continue`,
          // Squashed into one commit, it is no ancestor, but merging it would change nothing (asked without merge programs of the config).
          `  if ${GIT} merge-base --is-ancestor HEAD "$b" || { ! ${GIT} config --get-regexp '^merge\\..*\\.driver$' >/dev/null && t=$(${SAFE_GIT} merge-tree --write-tree "$b" HEAD 2>/dev/null) && [ "$t" = "$(${GIT} rev-parse "$b^{tree}")" ]; }; then printf 1; break; fi`,
          'done',
          'printf \'\\036%s\\036%s\' "$ref" "$tip"',
          'exit 0',
        ].join('\n'),
      );
      const [dirty, commits, merged, ref, tip] = out.split(MARK);
      return { dirty: Boolean(dirty.trim()), commits: Number(commits) || 0, merged: merged === '1', ref, tip };
    } catch (err) {
      if (err.exitCode === 3) return null;
      throw err;
    }
  }

  /**
   * Take it away if nothing gets lost. Gives { removed, branch: 'gone' | 'kept', why? }.
   * With `later` a thread may still go on in it: it is remembered and comes back (restore).
   */
  async remove(machine, w, { later = false } = {}) {
    const stays = (why) => ({ path: w.path, removed: false, branch: 'kept', name: w.branch, why });
    let now;
    try {
      now = w.gone ? null : await this.look(machine, w);
      if (now?.dirty) return stays(tr('It has changes or files that are nowhere else.'));
      if (now) await inGit(machine, w.root, `git worktree remove ${shQuote(w.path)} && { rmdir ${shQuote(w.path.replace(/\/[^/]+$/, ''))} 2>/dev/null; true; }`);
    } catch (err) {
      return stays(err.message);
    }
    if (later) {
      Object.assign(w, { gone: true, ref: now?.ref || w.branch, tip: now?.tip ?? w.base });
      this.save();
      return { path: w.path, removed: true, branch: 'kept', name: w.branch };
    }
    this.items = this.items.filter((x) => x !== w);
    this.save();
    // Not `branch -d`: for that, pushed is as good as merged.
    const gone = await inGit(machine, w.root, `git merge-base --is-ancestor ${shQuote(`refs/heads/${w.branch}`)} HEAD && git branch -q -D ${shQuote(w.branch)}`).then(() => true, () => false);
    return { path: w.path, removed: true, branch: gone ? 'gone' : 'kept', name: w.branch };
  }

  /**
   * Its branch into the branch of the project it was made from, as a merge
   * commit. Only exactly the commit that was checked (`head`), only when the
   * project itself has nothing new (else the result would be one nobody
   * checked), and only into a project without changes of its own. Gives
   * { merged: commit } or { why, text }; the project is as it was then.
   *
   * It may be in there already: Vicar was cut off after the merge, or you merged
   * it yourself. Then `merged` is that merge, if it is one as made here, else
   * `head` itself with `byHand`. Never simply the newest commit: what you put on
   * top nobody checked.
   */
  async merge(machine, w, { head, message }) {
    if (!/^[0-9a-f]{40,64}$/.test(head ?? '')) throw new Error('head is required');
    const no = (why, text) => ({ why, text });
    if (!w.from) return no('branch', tr('The project was on no branch when the copy was made.'));
    const out = await askGit(
      machine,
      w.root,
      [
        'export GIT_TERMINAL_PROMPT=0 GIT_EDITOR=true LC_ALL=C',
        ...inRepo(w.root),
        `say() { printf '%s\\036%s' "$1" "$2"; exit 0; }`,
        `[ "$(${GIT} symbolic-ref --short -q HEAD)" = ${shQuote(w.from)} ] || say branch "$(${GIT} symbolic-ref --short -q HEAD)"`,
        `[ "$(${GIT} rev-parse -q --verify ${shQuote(`refs/heads/${w.branch}`)})" = ${head} ] || say moved`,
        `before=$(${GIT} rev-parse HEAD)`,
        `if ${GIT} merge-base --is-ancestor ${head} "$before"; then`,
        `  m=$(${GIT} rev-list --first-parent --merges --parents "${head}..$before" | sed -n 's/^\\([0-9a-f]*\\) \\([0-9a-f]*\\) ${head}$/\\1 \\2/p' | tail -n 1)`,
        `  [ -n "$m" ] && ${GIT} merge-base --is-ancestor "\${m#* }" ${head} && [ "$(${GIT} rev-parse "\${m% *}^{tree}")" = "$(${GIT} rev-parse "${head}^{tree}")" ] && say merged "\${m% *}"`,
        '  say there',
        'fi',
        `${GIT} merge-base --is-ancestor "$before" ${head} || say behind`,
        `for f in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD; do [ ! -e "$(${GIT} rev-parse --git-path $f)" ] || say dirty; done`,
        `[ -z "$(${GIT} status --porcelain --untracked-files=no --ignore-submodules=dirty | head -n 1)" ] || say dirty`,
        `if err=$(git merge -q --no-ff --no-edit -m ${shQuote(message)} ${head} 2>&1 </dev/null); then say merged "$(${GIT} rev-parse HEAD)"; fi`,
        // Only its own: you may have begun one there this very moment.
        `[ "$(${GIT} rev-parse -q --verify MERGE_HEAD)" != ${head} ] || git merge --abort >/dev/null 2>&1`,
        `[ "$(${GIT} rev-parse HEAD)" = "$before" ] && say failed "$err"`,
        'say broken "$err"',
      ].join('\n'),
      120_000,
    );
    const [state, text = ''] = out.split(MARK);
    if (state === 'merged') {
      log.info(`${w.branch} merged into ${w.from} in ${w.root} on ${machine.label}`);
      return { merged: text.trim() };
    }
    if (state === 'there') return { merged: head, byHand: true };
    return no(state, {
      branch: tr('The project is on the branch {now} and not on {from}.', { now: text.trim() || '?', from: w.from }),
      dirty: tr('The project has changes that are not committed.'),
      behind: tr('The project has new commits.'),
      moved: tr('The branch changed after it was checked.'),
    }[state] ?? tr('git could not merge: {error}', { error: text.trim().slice(-400) }));
  }

  /** Before a thread goes on in `cwd`: a copy that was cleaned up is made again, as it was. */
  async restore(machine, cwd) {
    const w = this.of(machine.id, cwd);
    if (!w) return;
    w.at = Date.now(); // not cleaned up right under it
    await this.cleaning; // one that is being looked at right now
    if (!w.gone) return;
    w.coming ??= inGit(
      machine,
      w.root,
      `[ -e ${shQuote(w.path)} ] || { git worktree prune; if git show-ref -q --verify ${shQuote(`refs/heads/${w.ref}`)}; then git worktree add -q ${shQuote(w.path)} ${shQuote(w.ref)}; else git worktree add -q -b ${shQuote(w.ref)} ${shQuote(w.path)} ${shQuote(w.tip)}; fi; }`,
    ).finally(() => delete w.coming);
    await w.coming;
    for (const k of ['gone', 'ref', 'tip']) delete w[k];
    this.save();
    log.info(`${w.path} is back`);
  }

  /** You want this one to stay, also without its thread. */
  keep(w) {
    w.keep = true;
    this.save();
  }

  // --- cleaning up --------------------------------------------------------------

  /** Look now and then for copies nobody needs. `wanted(machineId, path)`: something planned starts in it. */
  watch({ fleet, wanted = () => false }) {
    Object.assign(this, { fleet, wanted });
    const soon = (ms) => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.clean().catch((err) => log.warn(err.message)).finally(() => this.timer && soon(CLEAN_MS)), ms);
      this.timer.unref?.();
    };
    soon(60_000);
    fleet.on('gone', () => soon(30_000));
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  clean(now = Date.now()) {
    this.cleaning ??= (async () => {
      for (const w of [...this.items]) await this.cleanOne(w, now).catch((err) => log.debug(`${w.path}: ${err.message}`));
    })().finally(() => (this.cleaning = null));
    return this.cleaning;
  }

  /**
   * Without a thread it goes as soon as nothing is lost with it (its branch
   * stays while it is not merged). With one it goes once its work is merged and
   * the thread rests; the next message brings it back.
   */
  async cleanOne(w, now) {
    const machine = this.fleet.get(w.machineId);
    // Only with the threads of the machine at hand: without them every copy would look left over.
    if (machine?.status !== 'online' || w.keep || now - (w.at ?? 0) < REST_MS) return;
    const users = () => this.fleet.list().flatMap((m) => [...m.threads.values()]).filter((t) => t.copy?.path === w.path || inside(t.cwd, w.path));
    const rests = (t) => t.status === 'idle' && !t.running && !t.runs?.length && !t.queue?.length && !(t.limitedUntil > now) && now - Math.max(t.lastTurnAt ?? 0, t.doneAt ?? 0, t.created ?? 0) > REST_MS;
    const free = () => !this.wanted(w.machineId, w.path) && users().every(rests) && now - (w.at ?? 0) >= REST_MS;
    if (!free() || (w.gone && users().length)) return;
    if (!w.gone) {
      const at = await this.look(machine, w);
      if (at?.dirty) return;
      if (users().length && !(at?.merged && at.commits)) return;
      if (at && (await machine.exec(busyScript(w.path), { timeoutMs: 20_000 })).trim()) return;
      if (!free()) return; // meanwhile
    }
    const later = users().length > 0;
    const r = await this.remove(machine, w, { later });
    if (r.removed) log.info(`${w.path} on ${machine.label} is cleaned up, branch ${w.branch} ${r.branch}`);
  }
}

/** Prints something when a process works in that folder: a terminal, a server, an agent outside of Vicar. */
const busyScript = (dir) =>
  `cd /; ls -l /proc/[0-9]*/cwd 2>/dev/null | sed 's/^.* -> //' | while IFS= read -r c; do case "$c/" in ${shQuote(dir)}/*) echo busy; break ;; esac; done; exit 0`;

/** What became of a session's copy, in a sentence for you. */
export function worktreeNote(r) {
  if (!r) return '';
  if (!r.removed) return tr('Its copy of the project stays, so that nothing in it is lost: {path} (branch {branch}).', { path: r.path, branch: r.name });
  return r.branch === 'gone' ? tr('Its copy of the project is removed.') : tr('Its copy of the project is removed; its commits are on the branch {branch}.', { branch: r.name });
}
