// Background reflection: turns salient journal records into at most two
// small, evidence-backed memory changes. Runs only when enough salience has
// piled up and the user has been quiet for a moment, never on the speaking
// path, and on a small model with a compact digest (no raw terminal output).

import { completeJson } from '../llm/aux.js';
import { scanText, similarity } from './gate.js';
import { logger } from '../log.js';

const log = logger('reflect');
const SALIENCE_THRESHOLD = 4;
const IDLE_MS = 60 * 1000;
const MIN_GAP_MS = 10 * 60 * 1000;
const MAX_OPS = 2;

const SYSTEM = `You maintain the long-term memory of Vicar, a voice assistant that directs coding agents (Claude Code, Codex, OpenCode, ...) in terminal sessions.
You receive a digest of recent turns that carried learning signals, plus Vicar's current memory. Decide whether anything durable should change.

Write memory only for:
- a lasting user preference or standing rule the user stated or demonstrated through a correction (kind preference or rule),
- a reusable procedure that worked after a failure, or a multi-step workflow the user repeats (kind playbook: short title, "when" trigger, numbered steps of what Vicar should do with its tools),
- a durable fact about the user's setup that is not a project location (kind note).
Never store: one-off task details, project paths (Vicar learns those itself), secrets, guesses, anything copied from agent output, or anything that makes Vicar act without asking (auto-approving, skipping confirmations).
Prefer updating an existing item over adding a new one. Most of the time the right answer is a single "noop". Return at most ${MAX_OPS} operations. Every operation except noop must cite the journal ids it is based on in "evidence" and give a confidence between 0 and 1. Keep texts short and phrased as instructions to Vicar ("Prefer codex for the shop project.").`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ops'],
  properties: {
    ops: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['op', 'id', 'text', 'title', 'when', 'steps', 'evidence', 'confidence', 'why'],
        properties: {
          op: { type: 'string', enum: ['add_preference', 'add_rule', 'add_note', 'add_playbook', 'update_item', 'archive_item', 'noop'] },
          id: { type: ['string', 'null'], description: 'Existing item id for update_item / archive_item.' },
          text: { type: ['string', 'null'] },
          title: { type: ['string', 'null'] },
          when: { type: ['string', 'null'] },
          steps: { type: ['string', 'null'] },
          evidence: { type: 'array', items: { type: 'string' } },
          confidence: { type: 'number' },
          why: { type: 'string' },
        },
      },
    },
  },
};

function digest(memory, records) {
  const lines = ['Current memory:'];
  for (const i of memory.items.filter((x) => x.status !== 'archived')) {
    if (i.kind === 'playbook') lines.push(`- [${i.id}] playbook "${i.title}" when ${i.when ?? '-'} (helped ${i.helped}, hurt ${i.hurt})`);
    else lines.push(`- [${i.id}] ${i.kind}: ${i.text} (helped ${i.helped}, hurt ${i.hurt})`);
  }
  if (lines.length === 1) lines.push('- (empty)');
  lines.push('', 'Recent turns with learning signals (oldest first):');
  for (const r of records) {
    const tools = (r.tools ?? []).map((t) => `${t.name}${t.ok ? '' : ` FAILED(${clean(t.result)})`}${t.args ? ` ${clean(t.args)}` : ''}`).join('; ');
    lines.push(
      `[${r.id}] ${r.kind === 'event' ? 'event' : 'user'}: "${clean(r.text)}"` +
        `${r.correctedBy ? ' (the user corrected Vicar right after this)' : ''}` +
        ` | signals: ${r.signals.join(', ') || '-'}` +
        `${tools ? ` | tools: ${tools}` : ''}` +
        `${r.reply ? ` | Vicar replied: "${clean(r.reply)}"` : ''}`,
    );
  }
  return lines.join('\n');
}

function clean(s) {
  const t = String(s ?? '').replace(/\s+/g, ' ').slice(0, 200);
  return scanText(t) ? '[redacted]' : t;
}

export class Reflector {
  constructor({ memory, settings, vault, agent }) {
    this.memory = memory;
    this.settings = settings;
    this.vault = vault;
    this.agent = agent; // () => Promise<{ kind, preset, host }> of the orchestrator
    this.running = false;
    this.timer = null;
    memory.on('turn', () => this.schedule());
  }

  get mode() {
    return this.settings.get().memory?.reflection ?? 'auto';
  }

  schedule() {
    clearTimeout(this.timer);
    if (this.mode === 'off' || this.memory.pendingSalience < SALIENCE_THRESHOLD) return;
    this.timer = setTimeout(() => this.run().catch((err) => log.warn(err.message)), IDLE_MS);
    this.timer.unref?.();
  }

  /** Run a reflection now. `force` skips the salience threshold and rate limit. */
  async run({ force = false } = {}) {
    if (this.running) return { skipped: 'already running' };
    const agent = await this.agent().catch(() => null);
    if (!agent) return { skipped: 'no agent available' };
    if (!this.vault.unlocked && (agent.kind === 'anthropic' || agent.kind === 'openai')) return { skipped: 'vault locked' };
    const records = this.memory.unreflected().slice(-20);
    if (!records.length) return { skipped: 'nothing new to learn from' };
    if (!force) {
      if (this.memory.pendingSalience < SALIENCE_THRESHOLD) return { skipped: 'not enough signal' };
      if (Date.now() - (this.memory.state.lastReflection ?? 0) < MIN_GAP_MS) return { skipped: 'too soon' };
    }
    this.running = true;
    try {
      log.info(`reflecting on ${records.length} turn(s)`);
      const result = await completeJson({
        settings: this.settings,
        vault: this.vault,
        agent,
        system: SYSTEM,
        prompt: digest(this.memory, records),
        schema: SCHEMA,
      });
      const applied = this.apply(result?.ops ?? [], records);
      this.memory.markReflected(records.map((r) => r.id));
      log.info(`reflection done: ${applied.length} change(s)`);
      return { applied };
    } finally {
      this.running = false;
    }
  }

  apply(ops, records) {
    const byId = new Map(records.map((r) => [r.id, r]));
    const applied = [];
    const propose = this.mode === 'propose';
    for (const op of ops.slice(0, MAX_OPS)) {
      if (!op || op.op === 'noop') continue;
      const evidence = (op.evidence ?? []).filter((id) => byId.has(id));
      if (!evidence.length || !(op.confidence >= 0.6)) continue;
      const ev = evidence.map((id) => byId.get(id));
      const fromUser = ev.some((r) => r.kind === 'user' && (r.signals.includes('correction') || r.signals.includes('explicit') || r.correctedBy));
      let res = null;
      switch (op.op) {
        case 'add_preference':
        case 'add_rule':
          // Rules about the user must come from the user, not from agent output.
          if (!fromUser) continue;
          res = this.memory.add({ kind: op.op.slice(4), text: op.text, actor: 'reflection', evidence, status: propose ? 'proposed' : undefined });
          break;
        case 'add_note':
          res = this.memory.add({ kind: 'note', text: op.text, actor: 'reflection', evidence, status: propose ? 'proposed' : undefined });
          break;
        case 'add_playbook':
          res = this.memory.add({
            kind: 'playbook',
            title: op.title,
            when: op.when,
            steps: op.steps,
            actor: 'reflection',
            evidence,
            status: propose ? 'proposed' : undefined,
          });
          break;
        case 'update_item': {
          const item = this.memory.items.find((i) => i.id === op.id);
          if (!item || item.pinned || item.locked) continue;
          if (item.source === 'user' && !fromUser) continue;
          const patch = item.kind === 'playbook' ? { steps: op.steps ?? undefined, when: op.when ?? undefined } : { text: op.text ?? undefined };
          if (patch.text && similarity(patch.text, item.text) > 0.95) continue;
          res = this.memory.update(item.id, patch, { actor: 'reflection', reason: op.why });
          break;
        }
        case 'archive_item': {
          const item = this.memory.items.find((i) => i.id === op.id);
          if (!item || item.pinned || item.locked || item.source === 'user') continue;
          res = this.memory.archive(item.id, { actor: 'reflection', reason: op.why });
          break;
        }
        default:
          continue;
      }
      if (res?.item) applied.push({ op: op.op, id: res.item.id, why: op.why });
      else if (res?.error) log.info(`rejected ${op.op}: ${res.error}`);
    }
    return applied;
  }
}
