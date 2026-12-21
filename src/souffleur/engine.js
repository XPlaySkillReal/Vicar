// The model behind the Souffleur: Claude Code in print mode (`claude -p`),
// signed in with your own account, on the machine the orchestrator runs on.
// No tools, no settings, no MCP servers, no saved session: text in, JSON out.
//
// It cannot be the orchestrator agent itself (as for memory reflection):
// `vicar send` runs in the middle of its turn, so it would wait for itself.

import { tr } from '../../web/js/i18n.js';

export class EngineError extends Error {
  /** @param {'missing'|'login'|'limit'|'timeout'|'offline'|'invalid'|'cancelled'|'failed'} code */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @param {{host: () => object, model: () => string}} opts */
export function claudeEngine({ host, model }) {
  return async function run({ system, input, schema, timeoutMs, effort = 'low', signal }) {
    let h;
    try {
      h = host();
    } catch (err) {
      throw new EngineError('offline', err.message);
    }
    const args = [
      '-p',
      '--model', model(),
      '--effort', effort,
      '--tools', '',
      '--strict-mcp-config',
      '--setting-sources', '',
      '--no-session-persistence',
      '--system-prompt', system,
      '--output-format', 'json',
      '--json-schema', JSON.stringify(schema),
    ];
    // What you write goes over stdin, never into the process list.
    const r = await h.exec('claude', args, { input: JSON.stringify(input), timeoutMs, signal });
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
