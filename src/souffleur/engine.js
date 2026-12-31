// The model behind the Souffleur, the memory review and automatic titles:
// Claude Code in print mode (`claude -p`), signed in with your own account, on
// the machine the orchestrator runs on. No tools, no settings, no MCP servers,
// no saved session: text in, JSON out.

import { tr } from '../../web/js/i18n.js';

export class EngineError extends Error {
  /** @param {'missing'|'login'|'limit'|'timeout'|'offline'|'invalid'|'cancelled'|'failed'} code */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @param {{machine: () => object, model: () => string}} opts */
export function claudeEngine({ machine, model }) {
  return async function run({ system, input, schema, timeoutMs, effort = 'low', signal, cwd, purpose }) {
    const stopped = new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new EngineError('cancelled', tr('Cancelled.'))), { once: true }));
    let r;
    try {
      if (signal?.aborted) throw new EngineError('cancelled', tr('Cancelled.'));
      const call = machine().call('think', { system, input: typeof input === 'string' ? input : JSON.stringify(input), schema, model: model(), effort, timeoutMs, cwd, purpose }, { timeoutMs: (timeoutMs ?? 60000) + 10000 });
      r = await (signal ? Promise.race([call, stopped]) : call);
    } catch (err) {
      throw err instanceof EngineError ? err : new EngineError('offline', err.message);
    }
    return parseResult(r);
  };
}

export function parseResult(r) {
  if (r.code === 130) throw new EngineError('cancelled', tr('Cancelled.'));
  if (r.code === 124) throw new EngineError('timeout', tr('Claude did not answer in time.'));
  if (r.code === 127) throw new EngineError('missing', tr('Claude Code is not available where the orchestrator runs. Install it there and sign in with: claude auth login'));
  let out = null;
  try {
    out = JSON.parse(r.stdout);
    if (Array.isArray(out)) out = out.findLast((x) => x?.type === 'result');
  } catch {
    /* handled below */
  }
  if (r.code === 0 && out && !out.is_error && out.structured_output && typeof out.structured_output === 'object') return out.structured_output;
  const said = String(out?.result || r.stderr || r.stdout || '').trim().split('\n').pop().slice(0, 200);
  if (/not logged in|\/login|authenticat|invalid api key|oauth/i.test(said)) {
    throw new EngineError('login', tr('Claude Code is not signed in where the orchestrator runs. Sign in there with: claude auth login'));
  }
  if (/limit/i.test(said)) throw new EngineError('limit', tr('Claude’s usage limit is reached: {text}', { text: said }));
  if (r.code === 0) throw new EngineError('invalid', tr('Claude’s answer could not be used.'));
  throw new EngineError('failed', tr('Claude Code failed: {text}', { text: said || r.code }));
}
