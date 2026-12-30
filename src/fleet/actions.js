// What a project offers to run, from the file .vicar.json at its top:
//
//   { "actions": [
//     { "name": "Setup", "command": "npm ci", "onCopy": true },
//     { "name": "Tests", "command": "npm test", "check": true },
//     { "name": "Deploy", "command": "npm run deploy", "deploy": true, "health": "https://shop.example.com/health" },
//     { "name": "Dev", "command": "npm run dev", "url": "http://localhost:5173" } ] }
//
// `onCopy` runs in a new copy of the project before its agent starts, `check`
// is how Vicar checks finished work (orchestrator/gate.js), `deploy` how it
// brings it live and `health` (an address or a command) how it sees that the
// service runs then (orchestrator/land.js). The rest runs when you press it.
// "deploy": false next to "actions" says that the project is not deployed. The
// commands come from the repository, so they are somebody else's until you
// allowed them: each one by its exact words, per machine and project. A changed
// one asks again.

import crypto from 'node:crypto';
import { paths, readKept, writeFileAtomic } from '../config.js';
import { shFolder } from '../shell.js';
import { tr } from '../../web/js/i18n.js';
import { GIT, MARK } from './changes.js';

const ACTIONS_FILE = '.vicar.json';
const MAX_BYTES = 64 * 1024;
const MAX_ACTIONS = 30;
// Nothing that shows as something else than it runs as.
const UNSEEN = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

const hash = (command) => crypto.createHash('sha256').update(command).digest('hex');

const readScript = (dir) =>
  [
    'export GIT_OPTIONAL_LOCKS=0 LC_ALL=C',
    `cd ${shFolder(dir)} 2>/dev/null || exit 3`,
    `r=$(${GIT} rev-parse --show-toplevel 2>/dev/null) && cd "$r"`,
    'r=$(pwd -P)',
    // A copy belongs to the project it was made from.
    `main=$(${GIT} worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')`,
    `printf '%s\\036%s\\036' "$r" "\${main:-$r}"`,
    `[ ! -f ${ACTIONS_FILE} ] || head -c ${MAX_BYTES + 1} ${ACTIONS_FILE}`,
    'exit 0',
  ].join('\n');

/** The actions in the text of a .vicar.json; throws what is wrong with it. */
export function parseActions(text) {
  if (!text.trim()) return [];
  const wrong = (what) => new Error(tr('{file}: {what}', { file: ACTIONS_FILE, what }));
  if (Buffer.byteLength(text) > MAX_BYTES) throw wrong(tr('it is too big'));
  let list;
  try {
    list = JSON.parse(text)?.actions ?? [];
  } catch (err) {
    throw wrong(err.message);
  }
  if (!Array.isArray(list) || list.length > MAX_ACTIONS) throw wrong(tr('“actions” is a list of at most {n}', { n: MAX_ACTIONS }));
  const names = new Set();
  return list.map((a) => {
    const [name, command] = [a?.name, a?.command].map((x) => (typeof x === 'string' ? x.trim() : ''));
    if (!name || !command || name.length > 60 || command.length > 4000) throw wrong(tr('every action needs a short “name” and a “command”'));
    if (UNSEEN.test(name) || /\n/.test(name) || UNSEEN.test(command)) throw wrong(tr('“{name}” has characters that cannot be seen', { name: name.replace(/[^\x20-\x7e]/g, '?') }));
    if (names.has(name)) throw wrong(tr('“{name}” is there twice', { name }));
    names.add(name);
    const deploy = a.deploy === true;
    const health = deploy && typeof a.health === 'string' ? a.health.trim() : '';
    if (health.length > 1000 || UNSEEN.test(health)) throw wrong(tr('“{name}” has characters that cannot be seen', { name }));
    const url = typeof a.url === 'string' && /^https?:\/\/[^\s"'<>]+$/.test(a.url) ? a.url : undefined;
    return { name, command, onCopy: a.onCopy === true && !deploy, ...(a.check === true && !deploy ? { check: true } : {}), ...(deploy ? { deploy } : {}), ...(health ? { health } : {}), ...(url ? { url } : {}) };
  });
}

/** Whether a command shows as what it runs as. */
export const isPlain = (command) => typeof command === 'string' && command.trim() !== '' && !UNSEEN.test(command);

/**
 * What a .vicar.json says about deploying: { none, ways: [{ command, health }], unclear }.
 * `text` is undefined when there is no such file, null when it cannot be read.
 * `unclear` says why nothing here may be relied on: what cannot be understood
 * is never taken for "says nothing". "deploy": false counts whatever else is wrong.
 */
export function parseDeploy(text) {
  const say = (more) => ({ none: false, ways: [], unclear: null, ...more });
  const unclear = (what) => say({ unclear: tr('{file}: {what}', { file: ACTIONS_FILE, what }) });
  if (text === undefined) return say();
  if (text === null) return unclear(tr('it cannot be read'));
  const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const odd = (o) => Object.keys(o).find((k) => k !== 'deploy' && /^\s*deploy\s*$/i.test(k));
  let v;
  try {
    v = JSON.parse(text);
  } catch (err) {
    return unclear(err.message);
  }
  if (!isObject(v)) return unclear(tr('it is not what Vicar expects'));
  if (v.deploy === false) return say({ none: true });
  if (v.deploy !== undefined || odd(v)) return unclear(tr('“deploy” has to be false there, or stand in an action'));
  if (v.actions === undefined) return say();
  if (!Array.isArray(v.actions)) return unclear(tr('it is not what Vicar expects'));
  let actions;
  try {
    actions = parseActions(text);
  } catch (err) {
    return say({ unclear: err.message });
  }
  for (const a of v.actions) {
    const health = a.health === undefined || (a.deploy === true && typeof a.health === 'string' && a.health.trim());
    if (![undefined, true, false].includes(a.deploy) || odd(a) || !health) return unclear(tr('the deployment of “{name}” cannot be understood', { name: a.name }));
  }
  return say({ ways: actions.filter((a) => a.deploy).map(({ command, health }) => ({ command, health })) });
}

const checkHints = (dir) =>
  [
    `cd ${shFolder(dir)} || exit 3`,
    'if [ -f package.json ]; then for l in pnpm-lock.yaml yarn.lock bun.lockb bun.lock; do [ ! -f $l ] || echo "lock:$l"; done; fi',
    '[ ! -f Cargo.toml ] || echo cargo; [ ! -f go.mod ] || echo go',
    "[ ! -f pytest.ini ] && ! grep -qs 'pytest' pyproject.toml setup.cfg tox.ini || echo pytest",
    `[ ! -f package.json ] || { printf '\\036'; head -c ${MAX_BYTES} package.json; }`,
    'exit 0',
  ].join('\n');

/** From what lies at the top of a project, the commands that would check it, or with `names` other scripts of its package.json. */
export function suggestChecks(text, names = ['typecheck', 'lint', 'test']) {
  const [hints, pkg = ''] = text.split(MARK);
  const has = (h) => names.includes('test') && hints.split('\n').includes(h);
  const out = [];
  try {
    const scripts = JSON.parse(pkg || '{}').scripts ?? {};
    const by = /lock:pnpm/.test(hints) ? 'pnpm' : /lock:yarn/.test(hints) ? 'yarn' : /lock:bun/.test(hints) ? 'bun' : 'npm';
    for (const name of names) {
      const s = scripts[name];
      if (typeof s === 'string' && s.trim() && !/no test specified/.test(s)) out.push(`${by} run ${name}`);
    }
  } catch {
    /* no package.json one could read */
  }
  if (has('cargo')) out.push('cargo test');
  if (has('go')) out.push('go test ./...');
  if (has('pytest')) out.push('python3 -m pytest -q');
  return out;
}

export class Actions {
  constructor(file = paths.actions) {
    this.file = file;
    this.allowed = readKept(file, [], Array.isArray); // [{ machineId, project, commands: [hash], checks: [command]?, noChecks?, deploy?, noDeploy?, healthOf?, always? }]: `checks` were suggested by Vicar and allowed, `noChecks` says you want none, `deploy` is the command you named, `always` how far finished work goes by itself (orchestrator/land.js)
  }

  of(machineId, project) {
    return this.allowed.find((a) => a.machineId === machineId && a.project === project);
  }

  /** { root, project, actions: [{ name, command, onCopy, url, allowed }] } for the project a folder is in. */
  async list(machine, dir, { only = null } = {}) {
    if (!dir) throw new Error(tr('Vicar does not know the folder of this session.'));
    const out = await machine.exec(readScript(dir)).catch((err) => {
      throw (err.exitCode ?? err.code) === 3 ? new Error(tr('The folder {dir} is not there.', { dir })) : err;
    });
    const [root, project, ...rest] = out.split(MARK);
    if (only === 'place') return { root, project };
    if (only === 'text') return { root, project, text: rest.join(MARK) };
    const known = new Set(this.of(machine.id, project)?.commands);
    return { root, project, actions: parseActions(rest.join(MARK)).map((a) => ({ ...a, allowed: known.has(hash(a.command)) })) };
  }

  /** You allow these commands, as you were shown them; one that is not in the project any more is refused. */
  async allow(machine, dir, commands) {
    const now = await this.list(machine, dir);
    if (!commands.length || !commands.every((c) => now.actions.some((a) => a.command === c))) throw new Error(tr('The project’s commands changed meanwhile. Look at them again.'));
    let entry = this.of(machine.id, now.project);
    if (!entry) this.allowed.push((entry = { machineId: machine.id, project: now.project, commands: [] }));
    entry.commands = [...new Set([...entry.commands, ...commands.map(hash)])].slice(-200);
    writeFileAtomic(this.file, JSON.stringify(this.allowed, null, 1));
    return this.list(machine, dir);
  }

  /**
   * How finished work in `dir` can be checked: { project, checks: [{ name, command, allowed }], suggested, declined }.
   * The project's own list counts as well as the copy's: an agent cannot take a check off by editing its file.
   */
  async checks(machine, dir) {
    const here = await this.list(machine, dir);
    const main = here.project && here.project !== here.root ? await this.list(machine, here.project).catch(() => null) : null;
    const entry = this.of(machine.id, here.project);
    const known = new Set(entry?.commands);
    const all = new Map();
    for (const a of [...(main?.actions ?? []), ...here.actions]) if (a.check && !all.has(a.command)) all.set(a.command, { name: a.name, command: a.command, allowed: known.has(hash(a.command)) });
    let suggested = false;
    if (!all.size) {
      for (const command of entry?.checks ?? []) all.set(command, { name: command, command, allowed: true });
      if (!all.size && !entry?.noChecks) {
        const files = await machine.exec(checkHints(here.root));
        for (const command of suggestChecks(files)) all.set(command, { name: command, command, allowed: false });
        suggested = true;
      }
    }
    return { root: here.root, project: here.project, checks: [...all.values()], suggested, declined: Boolean(entry?.noChecks) };
  }

  /** Your answer to "may Vicar run this to check?". `commands` null: no, and do not ask again for this project. */
  allowChecks(machine, project, commands, { suggested = false } = {}) {
    let entry = this.of(machine.id, project);
    if (!entry) this.allowed.push((entry = { machineId: machine.id, project, commands: [] }));
    if (!commands) entry.noChecks = true;
    else {
      delete entry.noChecks;
      if (suggested) entry.checks = commands;
      else entry.commands = [...new Set([...entry.commands, ...commands.map(hash)])].slice(-200);
    }
    writeFileAtomic(this.file, JSON.stringify(this.allowed, null, 1));
  }

  /** Keep something you decided about a project; undefined takes it back. */
  remember(machineId, project, said) {
    let entry = this.of(machineId, project);
    if (!entry) this.allowed.push((entry = { machineId, project, commands: [] }));
    Object.assign(entry, said);
    writeFileAtomic(this.file, JSON.stringify(this.allowed, null, 1));
  }

  /**
   * How the project in `dir` is deployed: { root, project, none, unclear, ways: [{ command, health, allowed }], suggested, always }.
   * What it says itself goes first, then the command you named. `suggested` is only ever offered to you.
   */
  async deployment(machine, dir) {
    const { root, project, text } = await this.list(machine, dir, { only: 'text' });
    const said = this.of(machine.id, project) ?? {};
    const { none, ways, unclear } = parseDeploy(text || undefined);
    const known = new Set(said.commands);
    const out = { root, project, always: said.always ?? null, none, unclear, ways: ways.map((w) => ({ ...w, allowed: known.has(hash(w.command)) })), suggested: null };
    if (none || unclear || ways.length) return out;
    if (said.deploy) return { ...out, ways: [{ command: said.deploy, health: Object.values(said.healthOf ?? {}).find(Boolean), allowed: true }] };
    if (said.noDeploy) return { ...out, none: true };
    return { ...out, suggested: suggestChecks(await machine.exec(checkHints(root)), ['deploy'])[0] ?? null };
  }

  /** You said yes to this command: one the project names, or your own. */
  allowDeploy(machine, { project, ways }, command) {
    if (!isPlain(command) || command.length > 1000) throw new Error(tr('“{name}” has characters that cannot be seen', { name: tr('Deploy') }));
    if (ways.some((w) => w.command === command)) this.allowChecks(machine, project, [command]);
    else this.remember(machine.id, project, { deploy: command.trim(), noDeploy: undefined });
  }

  /** What Vicar keeps about landing work of a project, for you to look at: { deploy, never, always }, or null. */
  async saidOfLanding(machine, dir) {
    const { project } = await this.list(machine, dir, { only: 'place' });
    const { deploy = null, noDeploy, always = null, healthOf } = this.of(machine.id, project) ?? {};
    return deploy || noDeploy || always ? { deploy, health: (deploy && Object.values(healthOf ?? {}).find(Boolean)) || null, never: Boolean(noDeploy), always } : null;
  }

  /** You take that back. */
  async forgetLanding(machine, dir) {
    const { project } = await this.list(machine, dir, { only: 'place' });
    if (this.of(machine.id, project)) this.remember(machine.id, project, { deploy: undefined, tried: undefined, healthOf: undefined, noDeploy: undefined, noDeployAt: undefined, always: undefined });
  }

  /** What to run in a new copy before its agent starts: { setup, note }, `note` for the orchestrator. */
  async forCopy(machine, dir) {
    try {
      const { root, actions } = await this.list(machine, dir);
      const wanted = actions.filter((a) => a.onCopy);
      if (!wanted.length) return { setup: [], note: '' };
      if (!machine.can?.('run')) return { setup: [], note: ` The project's setup did not run: Vicar's app on ${machine.label} is too old for it.` };
      // All or none: a setup with a step missing is worse than none.
      if (!wanted.every((a) => a.allowed)) return { setup: [], note: ` The project's setup (${wanted.map((a) => a.command).join('; ')}) did not run in the copy: the user has not allowed it yet. They can under "Project commands" in the thread's menu.` };
      return { setup: wanted.map(({ name, command }) => ({ name, command, dir: root })), note: ` The project's setup runs there first (${wanted.map((a) => a.command).join('; ')}).` };
    } catch (err) {
      return { setup: [], note: ` The project's setup did not run: ${err.message}` };
    }
  }

  /** Run one in a thread's folder: only what you were shown and allowed. */
  async run(machine, thread, { name, command }) {
    const { root, actions } = await this.list(machine, thread.cwd);
    const action = actions.find((a) => a.name === name && a.command === command);
    if (!action) throw new Error(tr('The project’s commands changed meanwhile. Look at them again.'));
    if (!action.allowed) throw new Error(tr('Allow this command first.'));
    if (!machine.can?.('run')) throw new Error(tr('Vicar’s app on {machine} is too old for this. Update it under Settings → Machines.', { machine: machine.label }));
    return machine.call('thread.run', { thread: thread.id, name, command, url: action.url, dir: root });
  }
}
