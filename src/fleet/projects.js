// Which project a folder belongs to, so that threads stand under their project
// and not under the folder they happen to work in. git knows best: a worktree,
// a submodule or a folder inside belongs to the main checkout. Outside git it
// is the nearest folder above that has a project file.
//
// Every machine is asked in the background. What it said is kept: the usage and
// the history name folders for a long time after a worktree is gone.

import { EventEmitter } from 'node:events';
import { paths, readKept, writeFileAtomic } from '../config.js';
import { GIT, MARK } from './changes.js';
import { shFolder } from '../shell.js';
import { logger } from '../log.js';

const log = logger('projects');
const KNOWN_MS = 10 * 60_000; // a folder can become a repository later
const AT_ONCE = 50; // folders per question
const KEPT = 3000; // folders per machine
const FILES = ['.git', 'package.json', 'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'go.mod', 'pubspec.yaml', 'composer.json', 'Gemfile', 'pom.xml'];

/** By the path alone, where no machine can say: the usual places for worktrees. */
export function guessProject(cwd) {
  const m = /^(.*[^/])-worktrees\/[^/]+(?:\/|$)/.exec(cwd ?? '') ?? /^(.+?)\/(?:\.claude\/worktrees|\.worktrees)\/[^/]+(?:\/|$)/.exec(cwd ?? '');
  return m ? m[1] : (cwd ?? null);
}

/** For each folder: "git" or "dir" and its project, or "gone". The home directory is no project, though some keep it in git. */
const script = (dirs) =>
  [
    'export GIT_OPTIONAL_LOCKS=0 LC_ALL=C; home=$(cd 2>/dev/null && pwd -P)',
    'one() {',
    "  cd \"$1\" 2>/dev/null || { printf 'gone\\036\\036'; return; }",
    '  d=$(pwd -P)',
    `  while s=$(${GIT} rev-parse --show-superproject-working-tree 2>/dev/null) && [ -n "$s" ]; do cd "$s" || break; done`,
    `  m=$(${GIT} worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')`,
    '  case "$m" in */.git|*/.bare) m=${m%/*} ;; esac',
    '  if [ -n "$m" ] && [ "$m" != "$home" ] && [ "$m" != / ]; then printf \'git\\036%s\\036\' "$m"; return; fi',
    '  p=$d',
    '  while [ -n "$p" ] && [ "$p" != "$home" ]; do',
    `    for f in ${FILES.join(' ')}; do [ -e "$p/$f" ] && { printf 'dir\\036%s\\036' "$p"; return; }; done`,
    '    p=${p%/*}',
    '  done',
    "  printf 'dir\\036%s\\036' \"$d\"",
    '}',
    ...dirs.map((d) => `(one ${shFolder(d)})`),
    'exit 0',
  ].join('\n');

export class Projects extends EventEmitter {
  constructor({ fleet, worktrees = null, file = paths.projects, now = Date.now }) {
    super();
    Object.assign(this, { fleet, worktrees, file, now });
    const kept = readKept(file, {}, (v) => v && typeof v === 'object' && !Array.isArray(v));
    this.known = new Map(Object.entries(kept).map(([id, list]) => [id, new Map(Object.entries(list))])); // machine -> folder -> project
    this.asked = new Map(); // "machine folder" -> when
    this.answered = new Set(); // the same, once the question came back
    this.asking = new Map(); // machine -> the question on its way
  }

  /** The project's folder; a guess until the machine was asked. */
  of(machineId, cwd) {
    if (!cwd) return null;
    return this.known.get(machineId)?.get(cwd) ?? this.worktrees?.of(machineId, cwd)?.root ?? guessProject(cwd);
  }

  /** The machine was asked about it: `of` is more than a first guess. */
  sure(machineId, cwd) {
    return Boolean(this.known.get(machineId)?.has(cwd)) || this.answered.has(`${machineId} ${cwd}`);
  }

  /** Ask about those of [{ machineId, cwd }] that are not known, or not for a while. Emits 'change' for news. */
  async learn(places) {
    const wanted = new Map();
    for (const { machineId, cwd } of places) {
      if (typeof cwd !== 'string' || !/^[/~]/.test(cwd) || this.now() - (this.asked.get(`${machineId} ${cwd}`) ?? -Infinity) < KNOWN_MS) continue;
      if (this.fleet.get(machineId)?.status !== 'online') continue;
      if (!wanted.has(machineId)) wanted.set(machineId, new Set());
      wanted.get(machineId).add(cwd);
    }
    await Promise.all([...wanted].map(([id, dirs]) => this.ask(id, [...dirs])));
    // What somebody else is asking about right now.
    await Promise.all([...new Set(places.map((p) => p.machineId))].map((id) => this.asking.get(id)));
  }

  ask(machineId, dirs) {
    if (this.asked.size > 20_000) (this.asked.clear(), this.answered.clear());
    for (const d of dirs) this.asked.set(`${machineId} ${d}`, this.now());
    const run = (this.asking.get(machineId) ?? Promise.resolve()).then(async () => {
      const list = this.known.get(machineId) ?? new Map();
      let news = false;
      for (let i = 0; i < dirs.length; i += AT_ONCE) {
        const some = dirs.slice(i, i + AT_ONCE);
        try {
          const out = (await this.fleet.get(machineId).exec(script(some), { timeoutMs: 30_000 })).split(MARK);
          some.forEach((dir, n) => {
            const [how, root] = [out[2 * n], out[2 * n + 1]];
            if (!root || (how !== 'git' && how !== 'dir')) return; // gone: what was known stays
            const project = how === 'git' ? root : guessProject(root);
            if (list.get(dir) === project) return;
            list.set(dir, project);
            news = true;
          });
        } catch (err) {
          log.debug(`${machineId}: ${err.message}`);
        }
      }
      if (news) {
        this.known.set(machineId, new Map([...list].slice(-KEPT)));
        writeFileAtomic(this.file, JSON.stringify(Object.fromEntries([...this.known].map(([id, l]) => [id, Object.fromEntries(l)]))));
      }
      for (const d of dirs) this.answered.add(`${machineId} ${d}`);
      this.emit(news ? 'change' : 'asked');
    });
    this.asking.set(machineId, run);
    return run.finally(() => this.asking.get(machineId) === run && this.asking.delete(machineId));
  }
}
