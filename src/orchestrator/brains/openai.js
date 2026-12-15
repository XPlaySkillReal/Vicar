// Orchestrator brain for any OpenAI-compatible Chat Completions endpoint:
// OpenAI, OpenRouter, Google Gemini (OpenAI compatibility endpoint), Groq,
// Ollama, LM Studio, vLLM, ...

import { logger } from '../../log.js';

const log = logger('brain:openai');
const MAX_STEPS = 12;

export const OPENAI_PRESETS = {
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini', needsKey: true },
  openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-5-mini', needsKey: true },
  gemini: { label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', needsKey: true },
  groq: { label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b', needsKey: true },
  ollama: { label: 'Ollama (local)', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b', needsKey: false },
  custom: { label: 'Custom', baseUrl: '', model: '', needsKey: false },
};

export class OpenAIBrain {
  constructor({ settings, vault, runner, system }) {
    this.settings = settings;
    this.vault = vault;
    this.runner = runner;
    this.system = system;
    this.messages = [];
  }

  get config() {
    return this.settings.get().orchestrator.openai;
  }

  label() {
    const p = OPENAI_PRESETS[this.config.preset]?.label ?? 'OpenAI-compatible';
    return `${p} (${this.config.model})`;
  }

  reset() {
    this.messages = [];
  }

  turnCount() {
    return this.messages.filter((m) => m.role === 'user').length;
  }

  tools() {
    return this.runner.definitions().map((d) => ({
      type: 'function',
      function: { name: d.name, description: d.description, parameters: d.input_schema },
    }));
  }

  async turn({ content, emit, signal }) {
    const { baseUrl, model } = this.config;
    if (!baseUrl || !model) throw new Error('Set a base URL and model for the OpenAI-compatible brain in Settings.');
    const key = this.vault.getSecret(`openaiApiKey:${this.config.preset}`) ?? this.vault.getSecret('openaiApiKey') ?? process.env.OPENAI_API_KEY;
    const checkpoint = this.messages.length;
    this.messages.push({ role: 'user', content });

    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          signal,
          headers: {
            'content-type': 'application/json',
            ...(key ? { authorization: `Bearer ${key}` } : {}),
          },
          body: JSON.stringify({
            model,
            stream: true,
            messages: [{ role: 'system', content: this.system }, ...this.messages],
            tools: this.tools(),
            tool_choice: 'auto',
          }),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new Error(`${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
        }
        const { text, toolCalls } = await readStream(res.body, emit);
        const assistant = { role: 'assistant', content: text || null };
        if (toolCalls.length) {
          assistant.tool_calls = toolCalls.map((c) => ({
            id: c.id,
            type: 'function',
            function: { name: c.name, arguments: c.arguments || '{}' },
          }));
        }
        this.messages.push(assistant);
        if (!toolCalls.length) return;

        emit({ type: 'break' });
        const results = await Promise.all(
          toolCalls.map(async (c) => {
            let input = {};
            try {
              input = c.arguments ? JSON.parse(c.arguments) : {};
            } catch {
              return { role: 'tool', tool_call_id: c.id, content: 'Error: tool arguments were not valid JSON' };
            }
            emit({ type: 'tool_start', id: c.id, name: c.name, input });
            const r = await this.runner.run(c.name, input);
            emit({ type: 'tool_end', id: c.id, name: c.name, ok: r.ok, text: r.text });
            return { role: 'tool', tool_call_id: c.id, content: r.text };
          }),
        );
        this.messages.push(...results);
      }
      emit({ type: 'text', delta: 'I stopped after too many steps. Tell me how to continue.' });
    } catch (err) {
      this.messages.length = checkpoint;
      log.warn(err.message);
      throw new Error(`Model request failed: ${err.message}`);
    }
  }
}

async function readStream(body, emit) {
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  const calls = [];
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      let json;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      const delta = json.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) {
        text += delta.content;
        emit({ type: 'text', delta: delta.content });
      }
      for (const tc of delta.tool_calls ?? []) {
        const i = tc.index ?? calls.length;
        calls[i] ??= { id: tc.id ?? `call_${i}`, name: '', arguments: '' };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].name += tc.function.name;
        if (tc.function?.arguments) calls[i].arguments += tc.function.arguments;
      }
    }
  }
  return { text, toolCalls: calls.filter(Boolean) };
}
