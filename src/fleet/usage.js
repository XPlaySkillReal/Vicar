// Usage limits of the agents' accounts and what their turns used, as the hosts
// of all machines know it.

import { EventEmitter } from 'node:events';
import { limitName } from '../../web/js/limits.js';
import { agentLabel } from '../orchestrator/agents.js';

export class Usage extends EventEmitter {
  constructor({ fleet, projects = null }) {
    super();
    this.fleet = fleet;
    this.projects = projects;
    let sent = '';
    fleet.on('limits', () => {
      const now = JSON.stringify(this.list());
      if (now === sent) return;
      sent = now;
      this.emit('change');
    });
  }

  machines() {
    return this.fleet.list().filter((m) => m.kind !== 'remote');
  }

  /** [{ machineId, machine, agent, plan, account: { email, org }, credits, at, error, limits: [{ id, label, used, resetsAt }] }]; without a reset (0) it has not started. */
  list() {
    return this.machines().flatMap((m) => m.limits.map((l) => ({ machineId: m.id, machine: m.label, ...l })));
  }

  /** Ask the agents of every machine anew. */
  async refresh({ refresh = true } = {}) {
    await Promise.all(this.machines().filter((m) => m.status === 'online').map(async (m) => m.setLimits(await m.call('agents.limits', { refresh }, { timeoutMs: 60_000 }).catch(() => m.limits))));
    return this.list();
  }

  /** One line per account for the orchestrator; without `all` only what is worth a thought. */
  summary({ all = false } = {}) {
    const now = Date.now();
    const lines = this.list()
      .map((a) => ({ a, limits: a.limits.filter((l) => l.resetsAt > now && (all || l.used >= 50)) }))
      .filter((x) => x.limits.length)
      .map(({ a, limits }) => `${agentLabel(a.agent)} on ${a.machine}: ${limits.map((l) => `${limitName(l.id, (t) => t)} ${Math.round(l.used)}% used, resets ${new Date(l.resetsAt).toISOString().slice(0, 16)}Z`).join('; ')}`);
    return lines.length ? `Usage limits: ${lines.join(' | ')}` : '';
  }

  /** The limit of an account that is nearly used up, or null. Those of a single model and of paid extras do not count. */
  full(machineId, agent, at = 95) {
    const a = this.list().find((x) => x.machineId === machineId && x.agent === agent);
    return a?.limits.find((l) => l.used >= at && l.resetsAt > Date.now() && !/^(seven_day|monthly)_/.test(l.id)) ?? null;
  }

  /** What was used, per day, agent, model and project of each machine. */
  async stats(range) {
    const rows = await Promise.all(this.machines().map((m) => (m.status === 'online' ? m.call('usage.stats', range).then((list) => list.map((r) => ({ ...r, machineId: m.id, machine: m.label })), () => []) : [])));
    const all = rows.flat();
    if (!this.projects) return all;
    await this.projects.learn(all);
    return all.map((r) => ({ ...r, project: this.projects.of(r.machineId, r.cwd) ?? r.cwd }));
  }
}
