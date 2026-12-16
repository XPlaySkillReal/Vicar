// Orchestrator brain running on Claude Code (your Claude subscription, no API
// key). One long-lived `claude -p` process speaks stream-json on stdin/stdout,
// so turns don't pay the CLI start-up cost. It has no built-in tools at all;
// its only tools are Vicar's (see hosts.js for how they reach it). It runs on
// the machine Vicar runs on or, over SSH, on one of your servers.

import readline from 'node:readline';
import { randomToken } from '../../crypto.js';
import { logger } from '../../log.js';

const log = logger('brain:claude-code');

export class ClaudeCodeBrain {
  constructor({ settings, bridge, system, host }) {
    this.settings = settings;
    this.bridge = bridge;
    this.system = system;
    this.host = host;
    this.child = null;
    this.starting = null;
    this.token = null;
    this.mcpFile = null;
    this.current = null; // { resolve, reject, emit }
    const cc = settings.get().orchestrator.claudeCode;
    // A Claude Code session lives on one machine; only resume it there.
    this.sessionId = (cc.sessionHost ?? 'local') === host.id ? cc.sessionId || null : null;
    this.turns = 0;
  }

  get config() {
    return this.settings.get().orchestrator.claudeCode;
  }

  label() {
    return `Claude Code${this.config.model ? ` (${this.config.model})` : ''}`;
  }

  turnCount() {
    return this.turns;
  }

  reset() {
    this.sessionId = null;
    this.settings.update({ orchestrator: { claudeCode: { sessionId: '', sessionHost: this.host.id } } });
    this.dispose();
  }

  ensureProcess() {
    if (this.child) return Promise.resolve();
    this.starting ??= this.startProcess().finally(() => (this.starting = null));
    return this.starting;
  }

  async startProcess() {
    this.token = this.bridge.issueToken();
    const server = await this.host.toolServer(this.bridge, this.token);
    const mcp = JSON.stringify({ mcpServers: { vicar: server } });
    // Remote: the config holds a token, so it goes into a private file
    // rather than onto the command line.
    let mcpArg = mcp;
    if (this.host.remote) {
      this.mcpFile = await this.host.writePrivateFile(`mcp-${randomToken().slice(0, 12)}.json`, mcp);
      mcpArg = this.mcpFile;
    }
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--system-prompt', this.system,
      '--mcp-config', mcpArg,
      '--strict-mcp-config',
      '--tools', '',
      '--allowedTools', 'mcp__vicar',
      '--permission-mode', 'dontAsk',
      '--setting-sources', 'project',
    ];
    if (this.config.model) args.push('--model', this.config.model);
    if (this.sessionId) args.push('--resume', this.sessionId);
    const command = this.config.command || 'claude';
    log.info(`starting ${command} on ${this.host.label}${this.sessionId ? ' (resuming)' : ''}`);
    const child = this.host.spawn(command, args);
    this.child = child;
    let stderr = '';
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
    child.on('error', (err) => this.fail(new Error(`Cannot start ${command}: ${err.message}`)));
    child.on('close', (code) => {
      if (this.child === child) this.child = null;
      this.bridge.revokeToken(this.token);
      if (this.current) {
        let why = stderr.trim().split('\n').slice(-2).join(' ');
        if (code === 127) why = `claude was not found on ${this.host.label}.`;
        else if (/log ?in|auth|credential/i.test(why)) why += ` Sign in on ${this.host.label} with "claude auth login".`;
        this.fail(new Error(`Claude Code exited (${code}). ${why}`));
      }
    });
    readline.createInterface({ input: child.stdout }).on('line', (line) => this.onLine(line));
  }

  onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.type === 'system' && msg.subtype === 'init') {
      if (msg.session_id && msg.session_id !== this.sessionId) {
        this.sessionId = msg.session_id;
        this.settings.update({ orchestrator: { claudeCode: { sessionId: msg.session_id, sessionHost: this.host.id } } });
      }
      const vicar = (msg.mcp_servers ?? []).find((s) => s.name === 'vicar');
      if (vicar && vicar.status !== 'connected') log.warn(`vicar MCP server status: ${vicar.status}`);
      return;
    }
    const cur = this.current;
    if (!cur) return;
    if (msg.type === 'stream_event') {
      const ev = msg.event ?? {};
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') cur.emit({ type: 'text', delta: ev.delta.text });
      if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') cur.emit({ type: 'break' });
      return;
    }
    if (msg.type === 'result') {
      this.current = null;
      if (msg.is_error || msg.subtype !== 'success') cur.reject(new Error(msg.result || `Claude Code: ${msg.subtype}`));
      else cur.resolve();
    }
  }

  fail(err) {
    const cur = this.current;
    this.current = null;
    cur?.reject(err);
  }

  async turn({ content, emit, signal }) {
    await this.ensureProcess();
    this.turns += 1;
    return new Promise((resolve, reject) => {
      this.current = { resolve, reject, emit };
      signal?.addEventListener('abort', () => {
        this.write({ type: 'control_request', request_id: `int-${Date.now()}`, request: { subtype: 'interrupt' } });
      });
      this.write({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: content }] } });
    });
  }

  write(obj) {
    try {
      this.child?.stdin.write(JSON.stringify(obj) + '\n');
    } catch (err) {
      this.fail(err);
    }
  }

  dispose() {
    const child = this.child;
    this.child = null;
    child?.kill();
    if (this.token) this.bridge.revokeToken(this.token);
    if (this.mcpFile) this.host.removeFile(this.mcpFile);
    this.mcpFile = null;
  }
}
