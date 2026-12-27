// Routes around a thread's project: the commands it offers, and its branch on
// the way to a pull request.

import { httpError } from '../http/http.js';
import { ProjectFiles } from './files.js';
import { draftPull, lookForPull, openPull, publicBranch, pushBranch, readBranch } from './publish.js';

export function projectRoutes(r, { threadCall, onMachine, actions, worktrees, engine }) {
  // --- commands of the project (.vicar.json) ---------------------------------------
  const there = (id, fn) =>
    onMachine(id, async (m) => {
      try {
        return await fn(m);
      } catch (err) {
        throw err.status ? err : httpError(409, err.message);
      }
    });
  const place = (from) => {
    const [machine, cwd] = [from.machine, from.cwd].map((x) => String(x ?? ''));
    if (!/^[/~]/.test(cwd)) throw httpError(400, 'cwd is required');
    return { machine, cwd };
  };
  const files = new ProjectFiles();
  r.on('GET', '/api/files', (ctx) => {
    const { machine, cwd } = place({ machine: ctx.query.get('machine'), cwd: ctx.query.get('cwd') });
    return there(machine, async (m) => ({ files: await files.find(m, cwd, ctx.query.get('q') ?? '') }));
  });
  r.on('GET', '/api/actions', (ctx) => {
    const { machine, cwd } = place({ machine: ctx.query.get('machine'), cwd: ctx.query.get('cwd') });
    return there(machine, (m) => actions.list(m, cwd));
  });
  // Your own click on the commands as they were shown.
  r.on('POST', '/api/actions/allow', (ctx) => {
    const { machine, cwd } = place(ctx.body ?? {});
    const { commands } = ctx.body;
    if (!Array.isArray(commands) || !commands.every((c) => typeof c === 'string')) throw httpError(400, 'commands is a list of texts');
    return there(machine, (m) => actions.allow(m, cwd, commands));
  });
  r.on('POST', '/api/threads/:id/run', threadCall(({ machine, thread, body }) => actions.run(machine, thread, { name: String(body.name ?? ''), command: String(body.command ?? '') })));
  r.on('POST', '/api/threads/:id/stop-run', threadCall(async ({ machine, thread, body }) => void (await machine.call('thread.stopRun', { thread: thread.id, item: String(body.item ?? '') }))));

  // --- its branch --------------------------------------------------------------------
  const from = (machine, thread) => ({ from: worktrees.of(machine.id, thread.cwd)?.from ?? '' });
  const shown = (body) => {
    if (!/^[0-9a-f]{40,64}$/.test(body.head)) throw httpError(400, 'head is required');
    return body.head;
  };
  r.on('GET', '/api/threads/:id/branch', threadCall(async ({ machine, thread, ctx }) => publicBranch(await readBranch(machine, thread.cwd, { ...from(machine, thread), diff: ctx.query.get('diff') === '1' }))));
  r.on('POST', '/api/threads/:id/push', threadCall(async ({ machine, thread, body }) => publicBranch(await pushBranch(machine, thread.cwd, { head: shown(body) }, from(machine, thread)))));
  // Whether there is a pull request already, and how one would be opened.
  r.on('GET', '/api/threads/:id/pull', threadCall(async ({ machine, thread }) => {
    const { place, gh, pr } = await lookForPull(machine, await readBranch(machine, thread.cwd, from(machine, thread)));
    return { host: place?.host ?? null, gh, pr };
  }));
  r.on('POST', '/api/threads/:id/pull/draft', threadCall(async ({ machine, thread }) => draftPull(engine, await readBranch(machine, thread.cwd, { ...from(machine, thread), diff: true }))));
  r.on('POST', '/api/threads/:id/pull', threadCall(({ machine, thread, body }) => openPull(machine, thread.cwd, { ...body, head: shown(body) }, from(machine, thread))));
}
