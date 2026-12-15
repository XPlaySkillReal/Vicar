// Orchestrator brain running on Claude Code (your Claude subscription, no API
// key). One long-lived `claude -p` process speaks stream-json on stdin/stdout,
// so turns don't pay the CLI start-up cost. It has no built-in tools at all;
// its only tools are Vicar's, served through bin/vicar-mcp.js.

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { BRIDGE_SCRIPT } from '../bridge.js';
import { ensureDir, paths } from '../../config.js';
import { logger } from '../../log.js';

const log = logger('brain:claude-code');

export class ClaudeCodeBrain {
  constructor({ settings, bridge, system }) {
    this.settings = settings;
    this.bridge = bridge;
    this.system = system;
    this.child = null;
    this.token = null;
    this.current = null; // { resolve, reject, emit }
    this.sessionId = settings.get().orchestrator.claudeCode.sessionId || null;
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
    this.settings.update({ orchestrator: { claudeCode: { sessionId: '' } } });
    this.dispose();
  }

  ensureProcess() {
    if (this.child) return;
    ensureDir(paths.brainDir);
    this.token = this.bridge.issueToken();
    const mcp = {
      mcpServers: {
        vicar: { type: 'stdio', command: process.execPath, args: [BRIDGE_SCRIPT], env: this.bridge.env(this.token) },
      },
    };
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--system-prompt', this.system,
      '--mcp-config', JSON.stringify(mcp),
      '--strict-mcp-config',
      '--tools', '',
      '--allowedTools', 'mcp__vicar',
      '--permission-mode', 'dontAsk',
      '--setting-sources', 'project',
    ];
    if (this.config.model) args.push('--model', this.config.model);
    if (this.sessionId) args.push('--resume', this.sessionId);
    const command = this.config.command || 'claude';
    log.info(`starting ${command}${this.sessionId ? ' (resuming)' : ''}`);
    const child = spawn(command, args, { cwd: paths.brainDir, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    this.child = child;
    let stderr = '';
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
    child.on('error', (err) => this.fail(new Error(`Cannot start ${command}: ${err.message}`)));
    child.on('close', (code) => {
      if (this.child === child) this.child = null;
      this.bridge.revokeToken(this.token);
      if (this.current) this.fail(new Error(`Claude Code exited (${code}). ${stderr.trim().split('\n').slice(-2).join(' ')}`));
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
        this.settings.update({ orchestrator: { claudeCode: { sessionId: msg.session_id } } });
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
    this.ensureProcess();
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
  }
}

export function claudeAvailable(command = 'claude') {
  const dirs = (process.env.PATH ?? '').split(':');
  return dirs.some((d) => {
    try {
      fs.accessSync(`${d}/${command}`, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}
