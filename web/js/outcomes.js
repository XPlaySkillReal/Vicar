// How a task, or something the orchestrator ran, came out, in the few groups
// that the history draws and filters by. Also used by the server.

export const taskOutcome = (r) => (r.state === 'done' ? 'done' : r.state === 'failed' ? 'failed' : r.endedAt || ['stopped', 'closed'].includes(r.state) ? 'stopped' : 'open');

export const auditOutcome = (r) => (r.outcome === 'ok' ? 'done' : r.outcome === 'error' ? 'failed' : 'stopped');

/** The groups in the order they are stacked. */
export const OUTCOME_ORDER = ['done', 'open', 'stopped', 'failed'];
