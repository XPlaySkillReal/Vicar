// Orchestrator brain for any agent that speaks the Agent Client Protocol
// (JSON-RPC 2.0 over stdio): OpenCode (`opencode acp`), Antigravity
// (`agy acp`), Gemini CLI (`gemini --experimental-acp`), Codex and Claude Code
// through their ACP adapters, and others. Vicar's tools are handed to the
// agent as an MCP server in session/new; every other tool permission request
// is rejected, so the brain cannot edit files or run shell commands itself.
// The agent runs on the machine Vicar runs on or, over SSH, on a server
// (then it needs MCP-over-HTTP support, see hosts.js).

import readline from 'node:readline';
import { TOOL_DEFS } from '../tools.js';
import { logger } from '../../log.js';

const log = logger('brain:acp');
const TOOL_NAMES = TOOL_DEFS.map((d) => d.name);

export const ACP_PRESETS = {
  opencode: { label: 'OpenCode', command: 'opencode acp' },
  agy: { label: 'Antigravity', command: 'agy acp' },
  gemini: { label: 'Gemini CLI', command: 'gemini --experimental-acp' },
  codex: { label: 'Codex (ACP adapter)', command: 'npx -y @zed-industries/codex-acp' },
  'claude-acp': { label: 'Claude Code (ACP adapter)', command: 'npx -y @zed-industries/claude-code-acp' },
  custom: { label: 'Custom ACP agent', command: '' },
};

export class AcpBrain {
  constructor({ settings, bridge, system, host, preset = null }) {
    this.settings = settings;
    this.bridge = bridge;
    this.system = system;
    this.host = host;
    this.preset = preset; // set by "Automatic"; otherwise from settings
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.sessionId = null;
    this.ready = null;
    this.current = null;
    this.turns = 0;
    this.primed = false;
  }

  get config() {
    const acp = this.settings.get().orchestrator.acp;
    if (this.preset) return { preset: this.preset, command: ACP_PRESETS[this.preset]?.command ?? '' };
    return acp;
  }

  label() {
    return (ACP_PRESETS[this.config.preset]?.label ?? 'ACP agent').replace(' (ACP adapter)', '');
  }

  turnCount() {
    return this.turns;
  }

  reset() {
    this.dispose();
  }

  rpc(method, params) {
    const id = this.nextId++;
    this.send({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  send(msg) {
    this.child?.stdin.write(JSON.stringify(msg) + '\n');
  }

  start() {
    if (this.ready) return this.ready;
    const command = this.config.command || ACP_PRESETS[this.config.preset]?.command;
    if (!command) throw new Error('Set the command for the ACP agent in Settings.');
    this.token = this.bridge.issueToken();
    log.info(`starting ${command} on ${this.host.label}`);
    const child = this.host.spawnShell(command);
    this.child = child;
    let stderr = '';
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
    child.on('close', (code) => {
      if (this.child !== child) return;
      this.child = null;
      this.ready = null;
      this.bridge.revokeToken(this.token);
      const why = code === 127 ? `"${command.split(' ')[0]}" was not found on ${this.host.label}.` : stderr.trim().split('\n').slice(-2).join(' ');
      const err = new Error(`${this.label()} exited (${code}). ${why}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      this.current?.reject(err);
      this.current = null;
    });
    readline.createInterface({ input: child.stdout }).on('line', (line) => this.onLine(line));

    this.ready = (async () => {
      const init = await this.rpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'vicar', version: '0.1.0' },
      });
      const server = await this.host.toolServer(this.bridge, this.token);
      let mcp;
      if (server.type === 'stdio') {
        mcp = { name: 'vicar', command: server.command, args: server.args, env: Object.entries(server.env).map(([name, value]) => ({ name, value })) };
      } else {
        if (!init?.agentCapabilities?.mcpCapabilities?.http) {
          throw new Error(`${this.label()} cannot use Vicar's tools from ${this.host.label} (no MCP over HTTP). Use Claude Code or OpenCode there, or run Vicar on that machine.`);
        }
        mcp = { type: 'http', name: 'vicar', url: server.url, headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })) };
      }
      const res = await this.rpc('session/new', { cwd: await this.host.workDir(), mcpServers: [mcp] });
      this.sessionId = res.sessionId;
      this.primed = false;
    })();
    this.ready.catch(() => this.dispose());
    return this.ready;
  }

  onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    // Response to one of our requests
    if (msg.id !== undefined && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message ?? 'ACP error'));
      else p.resolve(msg.result ?? {});
      return;
    }
    // Notification from the agent
    if (msg.method === 'session/update') {
      const u = msg.params?.update ?? {};
      if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') this.current?.emit({ type: 'text', delta: u.content.text });
      if (u.sessionUpdate === 'tool_call') this.current?.emit({ type: 'break' });
      return;
    }
    // Request from the agent
    if (msg.method === 'session/request_permission') {
      const call = JSON.stringify(msg.params?.toolCall ?? {});
      const isVicar = TOOL_NAMES.some((n) => call.includes(n));
      const options = msg.params?.options ?? [];
      const pick = options.find((o) => o.kind === (isVicar ? 'allow_once' : 'reject_once')) ??
        options.find((o) => (isVicar ? o.kind?.startsWith('allow') : o.kind?.startsWith('reject')));
      if (!isVicar) log.info('rejected non-Vicar tool request from ACP agent');
      this.send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } },
      });
      return;
    }
    if (msg.id !== undefined && msg.method) {
      this.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Vicar does not support ${msg.method}` } });
    }
  }

  async turn({ content, emit, signal }) {
    await this.start();
    this.turns += 1;
    // ACP has no system prompt field, so the standing instructions lead the
    // first prompt of each session.
    const text = this.primed ? content : `<vicar-instructions>\n${this.system}\n</vicar-instructions>\n\n${content}`;
    this.primed = true;
    return new Promise((resolve, reject) => {
      this.current = { emit, resolve, reject };
      signal?.addEventListener('abort', () => this.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } }));
      this.rpc('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] })
        .then(() => resolve())
        .catch(reject)
        .finally(() => (this.current = null));
    });
  }

  dispose() {
    const child = this.child;
    this.child = null;
    this.ready = null;
    child?.kill();
    if (this.token) this.bridge.revokeToken(this.token);
  }
}
