// A small, cheap side-channel model for background jobs (memory reflection).
// It follows the orchestrator's choice so no extra credentials are needed:
// Claude API -> Claude Haiku 5.5, OpenAI-compatible -> the configured model,
// Claude Code -> a one-shot `claude -p` on the haiku alias, other agents ->
// one prompt in a fresh ACP session. CLI jobs run on the orchestrator's machine.

import readline from 'node:readline';
import Anthropic from '@anthropic-ai/sdk';
import { ACP_PRESETS } from '../orchestrator/brains/acp.js';

/** agent: { kind, preset, host } from the orchestrator. */
export async function completeJson({ settings, vault, agent, system, prompt, schema, signal }) {
  const o = settings.get().orchestrator;
  const override = settings.get().memory?.reflectionModel || '';
  const provider = agent.kind;

  if (provider === 'anthropic') {
    const key = vault.getSecret('anthropicApiKey');
    const client = key ? new Anthropic({ apiKey: key }) : new Anthropic();
    const res = await client.messages.create(
      {
        model: override || 'claude-haiku-5-5',
        max_tokens: 4000,
        system,
        messages: [{ role: 'user', content: prompt }],
        output_config: { effort: 'low', format: { type: 'json_schema', schema } },
      },
      { signal },
    );
    if (res.stop_reason === 'refusal') throw new Error('reflection refused');
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    return parseJsonLoose(text);
  }

  if (provider === 'openai') {
    const { baseUrl, model, preset } = o.openai;
    const key = vault.getSecret(`openaiApiKey:${preset}`) ?? vault.getSecret('openaiApiKey') ?? process.env.OPENAI_API_KEY;
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model: override || model,
        messages: [
          { role: 'system', content: `${system}\nRespond with JSON only, matching this schema: ${JSON.stringify(schema)}` },
          { role: 'user', content: prompt },
        ],
        response_format: { type: 'json_object' },
      }),
    });
    if (!res.ok) throw new Error(`reflection request failed: ${res.status}`);
    const json = await res.json();
    return parseJsonLoose(json.choices?.[0]?.message?.content ?? '');
  }

  const full = `${prompt}\n\nRespond with JSON only, matching this schema: ${JSON.stringify(schema)}`;
  if (provider === 'acp') {
    const command = agent.preset ? ACP_PRESETS[agent.preset]?.command : o.acp.command || ACP_PRESETS[o.acp.preset]?.command;
    return parseJsonLoose(await acpOnce(agent.host, command, `${system}\n\n${full}`, signal));
  }

  const command = o.claudeCode?.command || 'claude';
  const args = ['-p', full, '--model', override || 'haiku', '--output-format', 'json', '--system-prompt', system, '--tools', '', '--setting-sources', 'project', '--no-session-persistence'];
  const r = await agent.host.run(command, args, { timeoutMs: 120000 });
  if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || `claude exited ${r.code}`);
  const wrapper = JSON.parse(r.stdout);
  if (wrapper.is_error) throw new Error(wrapper.result || 'claude error');
  return parseJsonLoose(wrapper.result ?? '');
}

/** One prompt in a fresh ACP session without tools; returns the reply text. */
async function acpOnce(host, command, text, signal) {
  if (!command) throw new Error('No ACP agent configured');
  const child = host.spawnShell(command);
  const pending = new Map();
  let nextId = 1;
  let reply = '';
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ jsonrpc: '2.0', id, method, params });
    });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && !msg.method) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p?.reject(new Error(msg.error.message ?? 'ACP error'));
      else p?.resolve(msg.result ?? {});
    } else if (msg.method === 'session/update') {
      const u = msg.params?.update ?? {};
      if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') reply += u.content.text;
    } else if (msg.method === 'session/request_permission') {
      const reject = (msg.params?.options ?? []).find((x) => x.kind?.startsWith('reject'));
      send({ jsonrpc: '2.0', id: msg.id, result: { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } });
    }
  });
  const exited = new Promise((_, reject) => child.on('close', (code) => reject(new Error(`agent exited (${code})`))));
  const timer = setTimeout(() => child.kill(), 120000);
  signal?.addEventListener('abort', () => child.kill());
  try {
    const work = (async () => {
      await rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      const { sessionId } = await rpc('session/new', { cwd: await host.workDir(), mcpServers: [] });
      await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      return reply;
    })();
    return await Promise.race([work, exited]);
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

export function parseJsonLoose(text) {
  const t = String(text).trim();
  try {
    return JSON.parse(t);
  } catch {
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(t.slice(start, end + 1));
    throw new Error('Model did not return JSON');
  }
}
