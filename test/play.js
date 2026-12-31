// The whole server with real repositories. Fake agents play the orchestrator
// and the workers: what they do is set by each test in `play`. Import it
// before any Vicar module (it imports app-helpers.js).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanUp, dir, fakeWorld, startVicar, until } from './app-helpers.js';

Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null' });
fs.writeFileSync(path.join(dir, 'gitconfig'), '[user]\nname = Test\nemail = test@example.com\n');

export const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
export const put = (root, file, text) => (fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileSync(path.join(root, file), text));
export const has = (root, file) => fs.existsSync(path.join(root, file));
export const CHECK = 'sh check.sh'; // fails while there is a file "broken"

/** A project with one check; `remote` gives it a server to push to. */
export function repo(name, { actions = [{ name: 'Tests', command: CHECK, check: true }], files = {}, remote = false } = {}) {
  const root = path.join(fs.realpathSync(dir), name);
  put(root, 'base.txt', 'base\n');
  put(root, 'check.sh', '[ ! -e broken ]\n');
  if (actions) put(root, '.vicar.json', JSON.stringify({ actions }));
  for (const [file, text] of Object.entries(files)) put(root, file, text);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'first');
  if (remote) {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', `${root}.git`]);
    git(root, 'remote', 'add', 'origin', `${root}.git`);
    git(root, 'push', '-q', '-u', 'origin', 'main');
  }
  return root;
}

export async function stage({ times = {} } = {}) {
  const world = await fakeWorld();
  const play = {}; // orchestrator({ text, tool, say }), worker({ text, put, say, t, driver })
  const seen = { orchestrator: [], worker: [] };
  const { Driver } = world.agents.get('claude');
  const plain = Driver.prototype.send;
  Driver.prototype.send = async function send({ text }) {
    const t = this.thread;
    const role = t.meta.role ?? 'worker';
    seen[role].push(text);
    if (!play[role]) return plain.call(this, { text });
    t.session('s1');
    const turn = t.turn;
    let spoke = false;
    const say = (words) => ((spoke = true), t.item({ id: `m-${Math.random()}`, type: 'text', text: words }));
    await play[role]({ text, t, say, driver: this, tool: (name, args) => world.host.callTool(t, name, args), put: (file, words) => put(t.meta.cwd, file, words) });
    if (!spoke) say(role === 'orchestrator' ? 'ok' : 'It is there now.\n\nDetails below.');
    if (t.turn === turn) await t.turnEnded();
  };
  /** What the look at a diff finds: [{ where, what }]. */
  const looks = [];
  let defects = [];
  world.agents.answer = (job) => {
    looks.push({ ...job, input: Object.fromEntries([...job.input.matchAll(/^<(\w+)>\n([^]*?)\n<\/\1>$/gm)].map((m) => [m[1], m[2]])) });
    const found = typeof defects === 'function' ? defects(looks.at(-1)) : defects;
    return found?.code !== undefined ? found : { code: 0, stdout: JSON.stringify({ structured_output: { defects: found.map((d) => ({ kind: 'wrong', against: 'Nothing.', ...d })) } }) };
  };
  const s = { world, play, seen, looks, find: (d) => (defects = d), v: null };
  s.start = async () => {
    s.v = await startVicar(world, { brain: true, times: { poll: 30, healthMs: 600, ...times } });
    await s.v.signIn();
  };
  s.boot = async () => (await s.v.api('GET', '/api/bootstrap')).body;
  s.say = (text) => s.v.api('POST', '/api/say', { text });
  s.allow = (cwd, commands = [CHECK]) => s.v.api('POST', '/api/actions/allow', { machine: 'local', cwd, commands });
  s.thread = (title) => [...world.host.threads.values()].find((t) => t.meta.title === title);
  s.id = (title) => `local/${s.thread(title).id}`;
  s.task = async (title) => {
    const t = s.thread(title);
    return t && (await s.boot()).tasks.find((x) => x.sessionId === `local/${t.id}`);
  };
  /** Waits until the task of that thread is as `fn` wants it. */
  s.when = async (title, fn) => {
    let now;
    try {
      return await until(async () => ((now = await s.task(title)) && fn(now) ? now : null), 15_000);
    } catch (err) {
      throw new Error(`${title}: ${fn}: ${JSON.stringify(now)}`, { cause: err });
    }
  };
  s.checked = (title) => s.when(title, (t) => t.gate?.at);
  s.told = async (re) => (await s.boot()).transcript.filter((e) => e.role === 'assistant' && re.test(e.text));
  /** The orchestrator gives out one task, as after a wish of yours. */
  s.give = async (title, folder, prompt = `Do ${title}`, more = {}) => {
    let res;
    play.orchestrator = async ({ tool }) => {
      res ??= await tool('work', { folder, title, prompt, ...more });
    };
    await s.say(`go ${title}`);
    await until(() => res);
    assert.equal(res.ok, true, res.text);
    return res.text;
  };
  s.post = (title, route, body = {}) => s.v.api('POST', `/api/threads/${encodeURIComponent(s.id(title))}/${route}`, body);
  s.land = async (title, to, more = {}) => assert.equal((await s.post(title, 'land', { to, ...more })).status, 200);
  s.end = async () => {
    await s.v.stop();
    await cleanUp(world);
  };
  await s.start();
  await s.v.api('PUT', '/api/settings', { orchestrator: { agent: 'claude' }, sessions: { agent: 'claude' } });
  return s;
}
