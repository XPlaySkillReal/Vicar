// Routes around a thread's project: the commands it offers.

import { httpError } from '../http/http.js';

export function projectRoutes(r, { threadCall, onMachine, actions }) {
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
}
