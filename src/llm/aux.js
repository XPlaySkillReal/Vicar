// A small, cheap side-channel model for background jobs (memory reflection).
// It follows the orchestrator's provider choice so no extra credentials are
// needed: Claude API -> Claude Haiku 5.5, OpenAI-compatible -> the configured
// model, Claude Code / ACP -> a one-shot `claude -p` on the haiku alias.

import { spawn } from 'node:child_process';
import Anthropic from '@anthropic-ai/sdk';
import { paths, ensureDir } from '../config.js';
import { claudeAvailable } from '../orchestrator/brains/claude-code.js';

export async function completeJson({ settings, vault, system, prompt, schema, signal }) {
  const o = settings.get().orchestrator;
  const override = settings.get().memory?.reflectionModel || '';
  const provider = o.brain === 'openai' ? 'openai' : o.brain === 'anthropic' ? 'anthropic' : 'claude-cli';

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

  const command = o.claudeCode?.command || 'claude';
  if (!claudeAvailable(command)) throw new Error('No model available for reflection (install Claude Code or use an API brain).');
  ensureDir(paths.brainDir);
  const args = [
    '-p', `${prompt}\n\nRespond with JSON only, matching this schema: ${JSON.stringify(schema)}`,
    '--model', override || 'haiku',
    '--output-format', 'json',
    '--system-prompt', system,
    '--tools', '',
    '--setting-sources', 'project',
    '--no-session-persistence',
  ];
  const out = await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: paths.brainDir, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), 120000);
    signal?.addEventListener('abort', () => child.kill());
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim().split('\n').pop() || `claude exited ${code}`));
    });
  });
  const wrapper = JSON.parse(out);
  if (wrapper.is_error) throw new Error(wrapper.result || 'claude error');
  return parseJsonLoose(wrapper.result ?? '');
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
