// Orchestrator brain on the Claude API (Messages API, streaming, manual tool
// loop so dangerous tools can wait for the user's confirmation).
//
// The history is append-only: the system prompt and tool list never change
// within a conversation and old turns are never edited, which keeps prompt
// caching warm and satisfies the preserved-thinking history check. When the
// conversation gets long, the orchestrator starts a fresh one with a recap.

import Anthropic from '@anthropic-ai/sdk';
import { logger } from '../../log.js';

const log = logger('brain:anthropic');
const MAX_STEPS = 12;

// Models that accept server-side refusal fallbacks ("default" routing).
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-fable-5-1']);

export class AnthropicBrain {
  constructor({ settings, vault, runner, system }) {
    this.settings = settings;
    this.vault = vault;
    this.runner = runner;
    this.system = system;
    this.messages = [];
    this.client = null;
    this.clientKey = null;
    this.contextEditing = true;
  }

  get config() {
    return this.settings.get().orchestrator.anthropic;
  }

  label() {
    return `Claude API (${this.config.model})`;
  }

  getClient() {
    const key = this.vault.getSecret('anthropicApiKey') ?? null;
    if (!this.client || this.clientKey !== key) {
      // Without a stored key the SDK falls back to ANTHROPIC_API_KEY or an
      // `ant auth login` profile on the Vicar host.
      this.client = key ? new Anthropic({ apiKey: key }) : new Anthropic();
      this.clientKey = key;
    }
    return this.client;
  }

  reset() {
    this.messages = [];
  }

  turnCount() {
    return this.messages.filter((m) => m.role === 'user' && typeof m.content === 'string').length;
  }

  tools() {
    return this.runner.definitions().map((d) => ({ ...d, eager_input_streaming: true }));
  }

  async turn({ content, emit, signal }) {
    const { model, effort } = this.config;
    const client = this.getClient();
    const checkpoint = this.messages.length;
    this.messages.push({ role: 'user', content });
    let networkRetries = 0;

    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        const params = {
          model,
          max_tokens: 16000,
          system: this.system,
          tools: this.tools(),
          messages: this.messages,
          cache_control: { type: 'ephemeral' },
          output_config: { effort: effort || 'low' },
        };
        const betas = [];
        if (this.contextEditing) {
          // Server-side clearing of old tool results (session reads are the
          // bulk of the tokens). Doesn't count as a history edit, and clearing
          // in batches keeps cache invalidations rare.
          betas.push('context-management-2025-06-27');
          params.context_management = {
            edits: [
              {
                type: 'clear_tool_uses_20250919',
                trigger: { type: 'input_tokens', value: 24000 },
                keep: { type: 'tool_uses', value: 4 },
                clear_at_least: { type: 'input_tokens', value: 8000 },
              },
            ],
          };
        }
        if (FALLBACK_MODELS.has(model)) {
          betas.push('server-side-fallback-2026-07-01');
          params.fallbacks = 'default';
        }
        if (betas.length) params.betas = betas;

        const stream = client.beta.messages.stream(params, { signal });
        stream.on('text', (delta) => emit({ type: 'text', delta }));
        let message;
        try {
          message = await stream.finalMessage();
          networkRetries = 0;
        } catch (err) {
          if (signal?.aborted) throw err;
          if (err instanceof Anthropic.BadRequestError && this.contextEditing && /context_management|clear_tool_uses/i.test(err.message)) {
            log.warn('context editing not accepted here, continuing without it');
            this.contextEditing = false;
            continue;
          }
          // Retry only a dropped stream; API errors and missing credentials won't get better.
          const fatal = err instanceof Anthropic.APIError || /authenticat|api[_ ]?key|credential/i.test(String(err?.message));
          if (fatal || networkRetries++ >= 2) throw err;
          log.warn('stream dropped or tool input unparseable, retrying step');
          continue;
        }

        if (message.stop_reason === 'refusal') {
          this.messages.length = checkpoint;
          emit({ type: 'text', delta: "I can't help with that one." });
          return;
        }

        const toolUses = message.content.filter((b) => b.type === 'tool_use');
        if (message.stop_reason === 'max_tokens' && toolUses.length) {
          throw new Error('The model ran out of output tokens while calling a tool.');
        }
        this.messages.push({ role: 'assistant', content: message.content });
        if (message.stop_reason === 'pause_turn') continue;
        if (!toolUses.length) return;

        emit({ type: 'break' });
        const results = await Promise.all(
          toolUses.map(async (tu) => {
            const input = tu.input && typeof tu.input === 'object' ? tu.input : {};
            emit({ type: 'tool_start', id: tu.id, name: tu.name, input });
            const res = await this.runner.run(tu.name, input);
            emit({ type: 'tool_end', id: tu.id, name: tu.name, ok: res.ok, text: res.text });
            return { type: 'tool_result', tool_use_id: tu.id, content: res.text, ...(res.ok ? {} : { is_error: true }) };
          }),
        );
        this.messages.push({ role: 'user', content: results });
      }
      emit({ type: 'text', delta: 'I stopped after too many steps. Tell me how to continue.' });
    } catch (err) {
      // Keep the history consistent (no dangling tool calls) for the next turn.
      this.messages.length = checkpoint;
      throw friendlyError(err);
    }
  }
}

function friendlyError(err) {
  if (err instanceof Anthropic.AuthenticationError) {
    return new Error('Claude API authentication failed. Add an API key in Settings, or run `ant auth login` on the Vicar host.');
  }
  if (err instanceof Anthropic.RateLimitError) return new Error('Claude API rate limit reached. Try again in a moment.');
  if (err instanceof Anthropic.APIError) return new Error(`Claude API error: ${err.message}`);
  if (err?.name === 'CredentialsError' || /credentials/i.test(err?.message ?? '')) {
    return new Error('No Claude API credentials. Add an API key in Settings, or run `ant auth login` on the Vicar host.');
  }
  return err;
}
