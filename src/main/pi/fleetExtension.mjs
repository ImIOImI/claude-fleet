// Runs INSIDE the Pi coding agent (`pi -e <this file>`), in the workspace's own
// environment (host or WSL distro). Fleet writes it to disk at launch and loads
// it per session, so the user's own ~/.pi configuration is never modified.
//
// It gives a Pi session what fleet otherwise gets from claude-code:
//  - the workspace's model endpoint (from the same ANTHROPIC_* env contract)
//  - the claude-fleet-state MCP server
//  - a claude-dialect transcript in the directory fleet's watcher reads
//  - a busy/idle glyph in the terminal title (see activityDetector.ts)
//
// Plain ESM with node builtins only: it is shipped as text and has no build step.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const PROVIDER = 'claude-fleet';
const DEFAULT_CONTEXT = 32768;
const BUSY = '⠂';
const IDLE = '✳';

/** Provider definition for the workspace's endpoint, or null when none is set. */
export function providerFromEnv(env) {
  const baseUrl = env.ANTHROPIC_BASE_URL;
  const model = env.ANTHROPIC_MODEL;
  if (!baseUrl || !model) return null;
  const n = Number(env.CLAUDE_FLEET_CONTEXT_LENGTH);
  const contextWindow = Number.isFinite(n) && n > 0 ? n : DEFAULT_CONTEXT;
  return {
    baseUrl,
    api: 'anthropic-messages',
    apiKey: env.ANTHROPIC_AUTH_TOKEN || 'claude-fleet',
    authHeader: true,
    models: [
      {
        id: model,
        name: model,
        reasoning: true,
        input: ['text'],
        contextWindow,
        maxTokens: Math.max(1024, Math.min(16384, Math.floor(contextWindow / 4))),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      }
    ]
  };
}

function textOf(content) {
  if (typeof content === 'string') return content;
  return (content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
}

/** One Pi session entry → one claude-dialect transcript record, or null to skip. */
export function toTranscriptRecord(entry, ctx) {
  const m = entry?.type === 'message' ? entry.message : null;
  if (!m) return null;
  const base = {
    parentUuid: null,
    sessionId: ctx.sessionId,
    cwd: ctx.cwd,
    uuid: `${ctx.sessionId}:${entry.id}`,
    timestamp: entry.timestamp,
    version: 'pi'
  };
  if (m.role === 'user') {
    const text = textOf(m.content);
    return text ? { ...base, type: 'user', message: { role: 'user', content: text } } : null;
  }
  if (m.role === 'toolResult') {
    return {
      ...base,
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content: textOf(m.content), is_error: m.isError === true }]
      }
    };
  }
  if (m.role === 'assistant') {
    const content = [];
    for (const b of m.content ?? []) {
      if (b.type === 'text') content.push({ type: 'text', text: b.text });
      else if (b.type === 'thinking' && !b.redacted) content.push({ type: 'thinking', thinking: b.thinking });
      else if (b.type === 'toolCall') content.push({ type: 'tool_use', id: b.id, name: b.name, input: b.arguments ?? {} });
    }
    const u = m.usage ?? {};
    return {
      ...base,
      type: 'assistant',
      message: {
        id: `msg_${entry.id}`,
        role: 'assistant',
        model: m.model,
        content,
        stop_reason: m.stopReason === 'toolUse' ? 'tool_use' : m.stopReason === 'length' ? 'max_tokens' : 'end_turn',
        usage: {
          input_tokens: u.input ?? 0,
          output_tokens: u.output ?? 0,
          cache_read_input_tokens: u.cacheRead ?? 0,
          cache_creation_input_tokens: u.cacheWrite ?? 0
        }
      }
    };
  }
  return null;
}

function endsWithNewline(file) {
  const { size } = statSync(file);
  if (size === 0) return true;
  const fd = openSync(file, 'r');
  try {
    const b = Buffer.alloc(1);
    readSync(fd, b, 0, 1, size - 1);
    return b[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}

/** Append-only transcript writer. Idempotent: entries already in the file are skipped. */
export class TranscriptWriter {
  constructor(dir, sessionId, cwd) {
    this.ctx = { sessionId, cwd };
    this.dir = dir;
    this.file = join(dir, `${sessionId}.jsonl`);
    this.seen = new Set();
    if (existsSync(this.file)) {
      for (const line of readFileSync(this.file, 'utf8').split('\n')) {
        try {
          this.seen.add(JSON.parse(line).uuid);
        } catch {
          /* blank or torn line */
        }
      }
    }
  }

  sync(entries) {
    const lines = [];
    for (const entry of entries) {
      const rec = toTranscriptRecord(entry, this.ctx);
      if (!rec || this.seen.has(rec.uuid)) continue;
      this.seen.add(rec.uuid);
      lines.push(JSON.stringify(rec) + '\n');
    }
    if (lines.length === 0) return;
    mkdirSync(this.dir, { recursive: true });
    const lead = existsSync(this.file) && !endsWithNewline(this.file) ? '\n' : '';
    appendFileSync(this.file, lead + lines.join(''));
  }
}

export default function fleetExtension(pi) {
  const env = process.env;

  const provider = providerFromEnv(env);
  if (provider) pi.registerProvider(PROVIDER, provider);

  if (env.CLAUDE_FLEET_MCP_CONFIG) {
    try {
      const { mcpServers } = JSON.parse(readFileSync(env.CLAUDE_FLEET_MCP_CONFIG, 'utf8'));
      for (const [name, cfg] of Object.entries(mcpServers ?? {})) pi.registerMcpServer(name, cfg);
    } catch (err) {
      console.error(`[claude-fleet] MCP config not loaded: ${err.message}`);
    }
  }

  let writer = null;
  const sync = (ctx) => {
    if (!env.CLAUDE_FLEET_TRANSCRIPT_DIR) return;
    try {
      const id = ctx.sessionManager.getSessionId();
      if (writer?.ctx.sessionId !== id) writer = new TranscriptWriter(env.CLAUDE_FLEET_TRANSCRIPT_DIR, id, ctx.cwd);
      writer.sync(ctx.sessionManager.getEntries());
    } catch {
      /* observability must never break the session */
    }
  };
  const title = (ctx, glyph) => {
    if (ctx.hasUI) ctx.ui.setTitle(`${glyph} ${pi.getSessionName?.() || 'Pi'}`);
  };

  pi.on('session_start', (_e, ctx) => {
    sync(ctx);
    title(ctx, IDLE);
  });
  pi.on('agent_start', (_e, ctx) => {
    sync(ctx);
    title(ctx, BUSY);
  });
  pi.on('turn_end', (_e, ctx) => sync(ctx));
  pi.on('agent_settled', (_e, ctx) => {
    sync(ctx);
    title(ctx, IDLE);
  });
  pi.on('session_shutdown', (_e, ctx) => sync(ctx));
}
