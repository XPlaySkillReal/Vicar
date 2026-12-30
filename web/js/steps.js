// What a reply of the orchestrator did, in one line.

import { tr } from './i18n.js';

// Steps that only look: worth a line of their own only if nothing else happened.
const LOOKS = new Set(['list_threads', 'check_threads', 'read_thread', 'thread_changes', 'wait_for_thread', 'recall', 'list_tasks', 'usage_limits', 'card']);

/** What a reply did, in one line: the step under way, else what failed or changed something. */
export function stepsLine(tools, label) {
  const now = tools.findLast((t) => t.state === 'running');
  if (now) return label(now);
  const failed = tools.filter((t) => t.state === 'error');
  const did = failed.length ? failed : tools.filter((t) => !LOOKS.has(t.name));
  if (!did.length) return tools.length === 1 ? label(tools[0]) : tr('Looked around ({n} steps)', { n: tools.length });
  const names = [...new Set(did.map((t) => label(t)))];
  return names.slice(0, 2).join(' · ') + (names.length > 2 ? ` · +${names.length - 2}` : '');
}
