// Cross-workspace isolation regression for the fleet-state MCP surface (#146).
//
// The leak: scoped reads were gated behind an opt-in env flag that defaulted
// OFF, so by default a workspace's read tools returned EVERY workspace's
// sessions, costs, and (via the raw `query` hatch) full transcript bodies.
// These tests pin the two halves of the fix:
//   1. The default allowed-read set is the caller's OWN workspace - never
//      "unrestricted" (no flag required).
//   2. The typed read tools, given a caller-scoped context, never surface
//      another workspace's rows; and the scoped `query` tool (#174) uses a
//      per-call in-memory snapshot so isolation is structural, not row-filtered.

import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TOOLS, resolveAllowedWorkspaces, setInputWaitHandler, setSessionMappingHandler, setSummaryStatusHandler, setQueryEmbedder, setUsageRecorder, setConfigResolver, setClaimHandlers, setCaptureSettingsHandlers, setSearchHitHook, STANDING_RULE, _resetTelemetryForTests, type ToolCtx } from './mcpServer.js';
import type { SearchHitEvent } from './claims/searchHits.js';
import { CAPTURE_TOOL_NAMES, captureArgs } from './claims/captureCommand.js';
import { initializeResult, setPortExposureHandlers, setAwsCredentialsHandler, handleMcpRequestForTests, AWS_CREDENTIALS_METHOD, setGithubTokenHandlers, setNetworkAccessHandler, GITHUB_TOKEN_METHOD, GITHUB_REVOKE_METHOD, GITHUB_ASK_METHOD } from './mcpServer.js';
import { EMBED_DIM, EMBED_MODEL_ID } from './vectors.js';
import { sqliteReadSource } from './sqliteReadSource.js';
import { closeDb, openDb, stateKysely } from './db.js';
import { PerfStore } from './perfStore.js';
import { initPerf, shutdownPerf } from './perf.js';
import { disarmSentinel } from './perfSentinel.js';
import type { EffectivePerfConfig } from './perfConfig.js';

const WS_A = '01WORKSPACEAAAAAAAAAAAAAAA';
const WS_B = '01WORKSPACEBBBBBBBBBBBBBBB';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL, workspace_id TEXT NOT NULL, ts INTEGER,
      type TEXT NOT NULL, subtype TEXT, uuid TEXT, parent_uuid TEXT, model TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER,
      cache_creation_input_tokens INTEGER, service_tier TEXT, tool_name TEXT,
      tool_use_id TEXT, tool_input TEXT, tool_result_is_error INTEGER,
      raw_jsonl TEXT NOT NULL, dedup_key TEXT NOT NULL, UNIQUE(session_id, dedup_key)
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, cwd TEXT, started_at INTEGER,
      last_active_at INTEGER, ai_title TEXT, first_user_message TEXT, user_set_name TEXT
    );
    CREATE TABLE broker_sessions (
      workspace_id TEXT NOT NULL, broker_session_id TEXT NOT NULL,
      claude_session_id TEXT NOT NULL, learned_at INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, broker_session_id)
    );
  `);
  const sess = db.prepare(
    'INSERT INTO sessions (id, workspace_id, last_active_at, ai_title) VALUES (?,?,?,?)'
  );
  sess.run('sa', WS_A, 1000, 'A session');
  sess.run('sb', WS_B, 2000, 'B session (secret)');
  const ev = db.prepare(
    `INSERT INTO events (session_id, workspace_id, ts, type, model, input_tokens, output_tokens,
       service_tier, tool_name, tool_use_id, tool_input, tool_result_is_error, raw_jsonl, dedup_key)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  // A's session: one assistant token event + two tool_use events (a Bash and an Edit).
  ev.run('sa', WS_A, 1000, 'assistant', 'claude-x', 10, 20, 'standard', null, null, null, null, '{"a":1}', 'da');
  ev.run('sa', WS_A, 1100, 'assistant', 'claude-x', 0, 0, 'standard', 'Bash', 'u1', 'npm test', null, '{}', 'da2');
  ev.run('sa', WS_A, 1200, 'assistant', 'claude-x', 0, 0, 'standard', 'Edit', 'u2', '/workspace/foo.ts', null, '{}', 'da3');
  ev.run('sb', WS_B, 2000, 'assistant', 'claude-x', 99, 99, 'standard', null, null, null, null, '{"secret":true}', 'db');
  db.exec(`
    CREATE TABLE errors (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, workspace_id TEXT,
      session_id TEXT, source TEXT NOT NULL, level TEXT NOT NULL, type TEXT NOT NULL,
      message TEXT NOT NULL, stack TEXT, extra TEXT
    );
    CREATE TABLE session_summaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      summary TEXT NOT NULL,
      tags TEXT,
      source_max_event_id INTEGER NOT NULL,
      from_ts INTEGER,
      to_ts INTEGER,
      model TEXT,
      generated_at INTEGER NOT NULL,
      UNIQUE(session_id, source_max_event_id)
    );
    CREATE TABLE session_tags (
      workspace_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      tag TEXT NOT NULL,
      PRIMARY KEY (session_id, tag)
    );
    CREATE TABLE usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      workspace_id TEXT NOT NULL,
      session_id TEXT,
      kind TEXT NOT NULL,
      detail TEXT
    );
  `);
  const err = db.prepare(
    'INSERT INTO errors (ts, workspace_id, session_id, source, level, type, message) VALUES (?,?,?,?,?,?,?)'
  );
  err.run(1000, WS_A, 'sa', 'main', 'warn', 'mapping-unresolved', 'A degraded');
  err.run(2000, WS_B, 'sb', 'main', 'error', 'pty-attach-failed', 'B secret error');
  err.run(3000, null, null, 'main', 'error', 'uncaughtException', 'global crash');
  return db;
}

// query ATTACHes db.name, so it needs a real file (not :memory:). Mirror makeDb's
// rows into a temp-file DB. Returns the db + a cleanup fn.
function makeFileDb(): { db: Database.Database; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-q-'));
  const path = join(dir, 'state.db');
  const fileDb = new Database(path);
  fileDb.exec(`
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL, workspace_id TEXT NOT NULL, ts INTEGER,
      type TEXT NOT NULL, subtype TEXT, uuid TEXT, parent_uuid TEXT, model TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER,
      cache_creation_input_tokens INTEGER, service_tier TEXT, tool_name TEXT,
      tool_use_id TEXT, tool_input TEXT, tool_result_is_error INTEGER,
      raw_jsonl TEXT NOT NULL, dedup_key TEXT NOT NULL, UNIQUE(session_id, dedup_key)
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, cwd TEXT, started_at INTEGER,
      last_active_at INTEGER, ai_title TEXT, first_user_message TEXT, user_set_name TEXT
    );
    CREATE TABLE broker_sessions (
      workspace_id TEXT NOT NULL, broker_session_id TEXT NOT NULL,
      claude_session_id TEXT NOT NULL, learned_at INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, broker_session_id)
    );
    CREATE TABLE session_summaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      summary TEXT NOT NULL,
      tags TEXT,
      source_max_event_id INTEGER NOT NULL,
      from_ts INTEGER,
      to_ts INTEGER,
      model TEXT,
      generated_at INTEGER NOT NULL,
      UNIQUE(session_id, source_max_event_id)
    );
    CREATE TABLE session_tags (
      workspace_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      tag TEXT NOT NULL,
      PRIMARY KEY (session_id, tag)
    );
    CREATE TABLE usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      workspace_id TEXT NOT NULL,
      session_id TEXT,
      kind TEXT NOT NULL,
      detail TEXT
    );
    CREATE TABLE perf_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL,
      workspace_id TEXT,
      session_id TEXT,
      name TEXT,
      dur_ms REAL,
      trace_id TEXT,
      span_id TEXT,
      meta TEXT
    );
  `);
  const sess = fileDb.prepare('INSERT INTO sessions (id, workspace_id, last_active_at, ai_title) VALUES (?,?,?,?)');
  sess.run('sa', WS_A, 1000, 'A session');
  sess.run('sb', WS_B, 2000, 'B session (secret)');
  const ev = fileDb.prepare(
    `INSERT INTO events (session_id, workspace_id, ts, type, raw_jsonl, dedup_key) VALUES (?,?,?,?,?,?)`
  );
  ev.run('sa', WS_A, 1000, 'assistant', '{"a":1}', 'da');
  ev.run('sb', WS_B, 2000, 'assistant', '{"secret":true}', 'db');
  return { db: fileDb, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const rs = (d: Database.Database) => sqliteReadSource(d);

function tool(name: string) {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`tool ${name} not found`);
  return t;
}

// A connection bound to workspace A: it may read only its own workspace.
const ctxA: ToolCtx = { callerId: WS_A, allowedWorkspaces: new Set([WS_A]) };

let db: Database.Database;
beforeEach(async () => {
  db = makeDb();
});
afterEach(async () => {
  db.close();
});

describe('default read scope (#146)', () => {
  it('defaults to the caller\'s OWN workspace, never unrestricted', async () => {
    const allowed = await resolveAllowedWorkspaces(WS_A);
    expect([...allowed]).toEqual([WS_A]);
  });
});

describe('typed read tools are workspace-scoped (#146)', () => {
  it('list_sessions returns only the caller\'s sessions', async () => {
    const rows = (await tool('list_sessions').run(rs(db), {}, ctxA)) as Array<{ workspace_id: string }>;
    expect(rows.length).toBe(1);
    expect(rows.every((r) => r.workspace_id === WS_A)).toBe(true);
  });

  it('list_sessions cannot escape scope by naming another workspace', async () => {
    const rows = (await tool('list_sessions').run(rs(db), { workspace_id: WS_B }, ctxA)) as unknown[];
    expect(rows).toEqual([]);
  });

  it('get_session hides another workspace\'s session', async () => {
    expect(await tool('get_session').run(rs(db), { id: 'sb' }, ctxA)).toBeNull();
    expect(await tool('get_session').run(rs(db), { id: 'sa' }, ctxA)).not.toBeNull();
  });

  it('get_cost refuses another workspace\'s session', async () => {
    await expect(tool('get_cost').run(rs(db), { session_id: 'sb' }, ctxA)).rejects.toThrow(/not authorized/i);
    await expect(tool('get_cost').run(rs(db), { session_id: 'sa' }, ctxA)).resolves.toBeDefined();
  });

  it('list_events refuses another workspace\'s session', async () => {
    await expect(tool('list_events').run(rs(db), { session_id: 'sb' }, ctxA)).rejects.toThrow(/not authorized/i);
  });
});

describe('scoped query tool (#174)', { timeout: 30_000 }, () => {
  let fdb: Database.Database;
  let cleanup: () => void;
  beforeEach(async () => {
    ({ db: fdb, cleanup } = makeFileDb());
  });
  afterEach(async () => {
    fdb.close();
    cleanup();
  });
  const run = (args: Record<string, unknown>) => tool('query').run(rs(fdb), args, ctxA);

  it('returns only the caller\'s rows for a plain select', async () => {
    const rows = (await run({ sql: 'SELECT workspace_id FROM sessions' })) as Array<{ workspace_id: string }>;
    expect(rows.every((r) => r.workspace_id === WS_A)).toBe(true);
    expect(rows.length).toBe(1);
  });

  it('cannot reach another workspace via UNION / subquery / where', async () => {
    const r1 = (await run({ sql: "SELECT * FROM sessions WHERE workspace_id = '" + WS_B + "'" })) as unknown[];
    expect(r1).toEqual([]);
    const r2 = (await run({ sql: 'SELECT count(*) AS n FROM events' })) as Array<{ n: number }>;
    expect(r2[0].n).toBe(1); // only A's event is in the snapshot
  });

  it('cannot introspect/escape via sqlite_master', async () => {
    const names = (await run({ sql: 'SELECT name FROM sqlite_master ORDER BY name' })) as Array<{ name: string }>;
    expect(names.map((r) => r.name).sort()).toEqual(
      [
        'broker_sessions', 'events', 'perf_events', 'port_exposures', 'session_summaries', 'session_tags',
        'sessions', 'sqlite_autoindex_port_exposures_1', 'usage_events'
      ]
    );
  });

  it('omits raw_jsonl by default and includes it only with include_raw', async () => {
    await expect(run({ sql: 'SELECT raw_jsonl FROM events' })).rejects.toThrow(); // column not in snapshot
    const rows = (await run({ sql: 'SELECT raw_jsonl FROM events', include_raw: true })) as Array<{ raw_jsonl: string }>;
    expect(rows[0].raw_jsonl).toBe('{"a":1}'); // A\'s own row only
  });

  it('rejects writes / DDL / multi-statement', async () => {
    await expect(run({ sql: "INSERT INTO events (session_id) VALUES ('x')" })).rejects.toThrow(/read-only/i);
    await expect(run({ sql: 'DROP TABLE events' })).rejects.toThrow(/read-only/i);
    await expect(run({ sql: 'UPDATE sessions SET ai_title = 1' })).rejects.toThrow(/read-only/i);
    await expect(run({ sql: 'SELECT 1; SELECT 2' })).rejects.toThrow();
  });

  it('caps result rows via max_rows', async () => {
    const rows = (await run({ sql: 'SELECT 1 AS x FROM sessions, events', max_rows: 1 })) as unknown[];
    expect(rows.length).toBe(1);
  });

  it('supports bound params', async () => {
    const rows = (await run({ sql: 'SELECT id FROM sessions WHERE id = ?', params: ['sa'] })) as Array<{ id: string }>;
    expect(rows).toEqual([{ id: 'sa' }]);
  });
});

describe('query snapshot exposes phase-2 tables, workspace-scoped (#207)', { timeout: 30_000 }, () => {
  let fdb: Database.Database;
  let cleanup: () => void;
  beforeEach(async () => {
    ({ db: fdb, cleanup } = makeFileDb());
  });
  afterEach(async () => {
    fdb.close();
    cleanup();
  });
  const run = (args: Record<string, unknown>) => tool('query').run(rs(fdb), args, ctxA);

  it('session_tags are readable and scoped', async () => {
    fdb.prepare(`INSERT INTO session_tags VALUES (?, 'sa', 'broker')`).run(WS_A);
    fdb.prepare(`INSERT INTO session_tags VALUES (?, 'sb', 'secret-tag')`).run(WS_B);
    const rows = (await run({ sql: 'SELECT tag FROM session_tags ORDER BY tag' })) as Array<{ tag: string }>;
    expect(rows.map((r) => r.tag)).toEqual(['broker']);
  });

  it('session_summaries are readable and scoped', async () => {
    fdb.prepare(`INSERT INTO session_summaries (session_id, workspace_id, summary, source_max_event_id, generated_at) VALUES (?, ?, ?, ?, ?)`).run('sa', WS_A, 'A summary', 1, 1000);
    fdb.prepare(`INSERT INTO session_summaries (session_id, workspace_id, summary, source_max_event_id, generated_at) VALUES (?, ?, ?, ?, ?)`).run('sb', WS_B, 'B secret summary', 2, 2000);
    const rows = (await run({ sql: 'SELECT session_id FROM session_summaries ORDER BY session_id' })) as Array<{ session_id: string }>;
    expect(rows.map((r) => r.session_id)).toEqual(['sa']);
  });

  it('usage_events are readable and scoped', async () => {
    fdb.prepare(`INSERT INTO usage_events (ts, workspace_id, session_id, kind) VALUES (?, ?, ?, ?)`).run(1000, WS_A, 'sa', 'marked-useful');
    fdb.prepare(`INSERT INTO usage_events (ts, workspace_id, session_id, kind) VALUES (?, ?, ?, ?)`).run(2000, WS_B, 'sb', 'secret-event');
    const rows = (await run({ sql: 'SELECT kind FROM usage_events ORDER BY kind' })) as Array<{ kind: string }>;
    expect(rows.map((r) => r.kind)).toEqual(['marked-useful']);
  });
});

describe('list_events richer projection (#174)', () => {
  it('includes parsed tool-detail columns by default', async () => {
    const rows = (await tool('list_events').run(rs(db), { session_id: 'sa' }, ctxA)) as Array<Record<string, unknown>>;
    const edit = rows.find((r) => r.tool_name === 'Edit')!;
    expect(edit.tool_input).toBe('/workspace/foo.ts');
    expect(edit).toHaveProperty('tool_use_id', 'u2');
    expect(edit).toHaveProperty('tool_result_is_error');
  });

  it('filters by tool_name', async () => {
    const rows = (await tool('list_events').run(rs(db), { session_id: 'sa', tool_name: 'Bash' }, ctxA)) as unknown[];
    expect(rows.length).toBe(1);
    expect((rows[0] as { tool_input: string }).tool_input).toBe('npm test');
  });

  it('projects only requested columns', async () => {
    const rows = (await tool('list_events').run(
      rs(db), { session_id: 'sa', tool_name: 'Edit', columns: ['tool_name', 'tool_input'] }, ctxA
    )) as Array<Record<string, unknown>>;
    expect(Object.keys(rows[0]).sort()).toEqual(['tool_input', 'tool_name']);
  });

  it('rejects unknown column names', async () => {
    await expect(
      tool('list_events').run(rs(db), { session_id: 'sa', columns: ['raw_jsonl; DROP TABLE events'] }, ctxA)
    ).rejects.toThrow(/unknown column/i);
  });

  it('rejects raw_jsonl in the columns projection', async () => {
    await expect(tool('list_events').run(rs(db), { session_id: 'sa', columns: ['raw_jsonl'] }, ctxA)).rejects.toThrow(/unknown column/i);
  });
});

describe('ISO timestamps (#174)', () => {
  it('list_sessions adds ISO siblings for epoch fields', async () => {
    const rows = (await tool('list_sessions').run(rs(db), {}, ctxA)) as Array<Record<string, unknown>>;
    expect(rows[0].last_active_at_iso).toBe(new Date(1000).toISOString());
  });

  it('list_events adds ts_iso', async () => {
    const rows = (await tool('list_events').run(rs(db), { session_id: 'sa', tool_name: 'Bash' }, ctxA)) as Array<Record<string, unknown>>;
    expect(rows[0].ts_iso).toBe(new Date(1100).toISOString());
  });
});

describe('session_summary (#174)', () => {
  it('summarizes files, commands, cost and time span for an allowed session', async () => {
    const s = (await tool('session_summary').run(rs(db), { id: 'sa' }, ctxA)) as Record<string, unknown>;
    expect(s.session_id).toBe('sa');
    expect(s.filesEdited).toEqual(['/workspace/foo.ts']);
    expect(s.commands).toEqual(['npm test']);
    expect(s.last_active_at).toBe(1200);
    expect(s.last_active_at_iso).toBe(new Date(1200).toISOString());
    expect(typeof s.usd).toBe('number');
    expect(s.inputTokens).toBe(10);
  });

  it('refuses a session outside the allowed set', async () => {
    await expect(tool('session_summary').run(rs(db), { id: 'sb' }, ctxA)).rejects.toThrow(/not authorized/i);
  });
});

describe('list_errors', () => {
  const t = TOOLS.find((t) => t.name === 'list_errors')!;
  const ctx = (allowed: string[]): ToolCtx => ({
    callerId: allowed[0], allowedWorkspaces: new Set(allowed)
  });

  it('returns own-workspace errors + global (NULL) rows, never another workspace', async () => {
    const rows = (await t.run(rs(db), {}, ctx([WS_A]))) as Array<Record<string, unknown>>;
    const types = rows.map((r) => r.type);
    expect(types).toContain('mapping-unresolved'); // WS_A
    expect(types).toContain('uncaughtException');  // global
    expect(types).not.toContain('pty-attach-failed'); // WS_B — must be hidden
  });

  it('includes a ts_iso sibling and orders newest-first', async () => {
    const rows = (await t.run(rs(db), {}, ctx([WS_A]))) as Array<Record<string, unknown>>;
    expect(typeof rows[0].ts_iso).toBe('string');
    expect(rows[0].ts as number).toBeGreaterThanOrEqual(rows[rows.length - 1].ts as number);
  });

  it('filters by level', async () => {
    const rows = (await t.run(rs(db), { level: 'warn' }, ctx([WS_A]))) as Array<Record<string, unknown>>;
    expect(rows.every((r) => r.level === 'warn')).toBe(true);
  });

  it('workspace_id filter preserves global (NULL) crash rows', async () => {
    // An agent narrowing to its own workspace must still see global app crashes.
    const rows = (await t.run(rs(db), { workspace_id: WS_A }, ctx([WS_A]))) as Array<Record<string, unknown>>;
    const types = rows.map((r) => r.type);
    expect(types).toContain('mapping-unresolved'); // WS_A own row
    expect(types).toContain('uncaughtException');  // global NULL row
    expect(types).not.toContain('pty-attach-failed'); // WS_B — must stay hidden
  });
});

describe('signal_input_wait', () => {
  const ctx: ToolCtx = { callerId: 'ws-A', allowedWorkspaces: new Set(['ws-A']) };
  const tool = () => TOOLS.find((t) => t.name === 'signal_input_wait')!;

  afterEach(() => setInputWaitHandler(() => {}));

  it('forwards (callerId, sessionId, waiting) to the injected handler', async () => {
    const calls: Array<[string, string, boolean]> = [];
    setInputWaitHandler((c, s, w) => calls.push([c, s, w]));
    tool().run({} as never, { sessionId: 'sess-1', waiting: true }, ctx);
    expect(calls).toEqual([['ws-A', 'sess-1', true]]);
  });

  it('rejects bad args', async () => {
    setInputWaitHandler(() => {});
    expect(() => tool().run({} as never, { sessionId: 'x' }, ctx)).toThrow(/required/);
  });
});

describe('report_session_mapping (#207)', () => {
  afterEach(() => setSessionMappingHandler(() => {}));
  it('forwards (callerId, brokerSessionId, sessionId) to the injected handler', async () => {
    const calls: Array<[string, string, string]> = [];
    setSessionMappingHandler((c, b, s) => { calls.push([c, b, s]); });
    await tool('report_session_mapping').run({} as never, { brokerSessionId: 'tab-1', sessionId: 'uuid-9' }, ctxA);
    expect(calls).toEqual([[WS_A, 'tab-1', 'uuid-9']]);
  });
  it('rejects bad args', async () => {
    setSessionMappingHandler(() => {});
    await expect(tool('report_session_mapping').run({} as never, { brokerSessionId: 'x' }, ctxA)).rejects.toThrow(/required/);
  });
});

describe('report_summary_status (#230)', () => {
  afterEach(() => setSummaryStatusHandler(() => {}));
  it('forwards (callerId, sessionId, phase, detail) to the injected handler', async () => {
    const calls: Array<[string, string, string, Record<string, unknown>]> = [];
    setSummaryStatusHandler((c, s, p, d) => calls.push([c, s, p, d]));
    tool('report_summary_status').run({} as never, { sessionId: 'uuid-9', phase: 'rejected', detail: { rawLen: 12 } }, ctxA);
    expect(calls).toEqual([[WS_A, 'uuid-9', 'rejected', { rawLen: 12 }]]);
  });
  it('defaults detail to {} and tolerates a non-object detail', async () => {
    const calls: Array<Record<string, unknown>> = [];
    setSummaryStatusHandler((_c, _s, _p, d) => calls.push(d));
    tool('report_summary_status').run({} as never, { sessionId: 'uuid-9', phase: 'attempt' }, ctxA);
    tool('report_summary_status').run({} as never, { sessionId: 'uuid-9', phase: 'attempt', detail: 'nope' }, ctxA);
    expect(calls).toEqual([{}, {}]);
  });
  it('rejects bad args', async () => {
    setSummaryStatusHandler(() => {});
    expect(() => tool('report_summary_status').run({} as never, { sessionId: 'x' }, ctxA)).toThrow(/required/);
  });
});

describe('search_transcripts is workspace-scoped (#146)', () => {
  it('never returns a hit outside the caller allowed set', async () => {
    // Insert one embedding row per workspace directly into the test db.
    const enc = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    const unit = () => { const v = new Float32Array(EMBED_DIM); v[0] = 1; return v; };
    db.prepare(`CREATE TABLE IF NOT EXISTS embeddings (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT, session_id TEXT, kind TEXT, ref_event_id INTEGER, ts INTEGER, text TEXT, model_id TEXT, dim INTEGER, vec BLOB, dedup_key TEXT, UNIQUE(session_id,kind,dedup_key))`).run();
    const ins = db.prepare(`INSERT INTO embeddings (workspace_id,session_id,kind,ref_event_id,ts,text,model_id,dim,vec,dedup_key) VALUES (?,?,?,?,?,?,?,?,?,?)`);
    ins.run(WS_A, 'sa', 'turn', 1, 1000, 'A content', EMBED_MODEL_ID, EMBED_DIM, enc(unit()), 't1');
    ins.run(WS_B, 'sb', 'turn', 2, 2000, 'B secret content', EMBED_MODEL_ID, EMBED_DIM, enc(unit()), 't2');

    setQueryEmbedder(async (texts) => texts.map(() => unit()));
    const hits = (await tool('search_transcripts').run(rs(db), { query: 'anything' }, ctxA)) as Array<{ workspace_id?: string; workspaceId?: string }>;
    const wss = hits.map((h) => h.workspaceId ?? h.workspace_id);
    expect(wss).not.toContain(WS_B);
    expect(wss).toContain(WS_A);
  });
});

describe('mark_useful + get_config (#207)', () => {
  afterEach(async () => { setUsageRecorder(() => {}); setConfigResolver(() => ({})); });

  it('mark_useful records a marked-useful usage event for an allowed session', async () => {
    const events: unknown[] = [];
    setUsageRecorder((e) => { events.push(e); });
    await tool('mark_useful').run(rs(db), { sessionId: 'sa', note: 'led me to the fix' }, ctxA);
    expect(events).toEqual([{ workspaceId: WS_A, sessionId: 'sa', kind: 'marked-useful', detail: { note: 'led me to the fix' } }]);
  });

  it("mark_useful refuses a session outside the caller's allowed set", async () => {
    setUsageRecorder(() => { throw new Error('must not be called'); });
    await expect(tool('mark_useful').run(rs(db), { sessionId: 'sb' }, ctxA)).rejects.toThrow(/not found/);
  });

  it('get_config returns the resolver output for the caller', async () => {
    setConfigResolver((callerId) => ({ summarizer: { model: 'haiku', minNewTurns: 20 }, workspaceId: callerId }));
    const out = await tool('get_config').run(rs(db), {}, ctxA) as Record<string, unknown>;
    expect(out.workspaceId).toBe(WS_A);
  });
});

// ---------------------------------------------------------------------------
// callTool diagnostics: every tool-call failure must land in the error log
// with a stack (the #194 packaged-app crash surfaced as a bare one-line
// message with no server-side trace), and calls that stall must leave a
// breadcrumb saying WHICH stage hung (the first-call-hang investigation).
// ---------------------------------------------------------------------------
import { vi } from 'vitest';
import { setErrorSink } from './errorLog.js';
import { callTool, _setDbForTests, setReadScopeResolver, dispatchLineForTests, MAX_IN_FLIGHT_PER_CONNECTION, trackConnection } from './mcpServer.js';
import { EventEmitter as CloseEmitter } from 'node:events';
import type { ErrorRow } from './db.js';

describe('callTool diagnostics', () => {
  let rows: ErrorRow[] = [];
  let harness: { db: Database.Database; cleanup: () => void } | null = null;

  beforeEach(async () => {
    rows = [];
    setErrorSink((r) => rows.push(r));
  });
  afterEach(async () => {
    setErrorSink(null);
    _setDbForTests(null);
    setReadScopeResolver(async (id) => [id]);
    vi.useRealTimers();
    harness?.cleanup();
    harness = null;
  });

  it('logs mcp-tool-error with a stack when a tool throws, still returning an MCP error result', async () => {
    harness = makeFileDb();
    _setDbForTests(harness.db);
    const res = (await callTool(
      { name: 'query', arguments: { sql: 'DEFINITELY NOT SQL' } },
      WS_A
    )) as { isError?: boolean };
    expect(res.isError).toBe(true); // caller-facing behavior unchanged
    const row = rows.find((r) => r.type === 'mcp-tool-error');
    expect(row).toBeDefined();
    expect(row!.level).toBe('error');
    expect(row!.workspaceId).toBe(WS_A);
    expect(row!.extra?.tool).toBe('query');
    expect(row!.stack).toBeTruthy();
  });

  it('caps the error text a tool returns', async () => {
    harness = makeFileDb();
    _setDbForTests(harness.db);
    const res = (await callTool(
      { name: 'query', arguments: { sql: `SELECT ${'x'.repeat(100_000)} FROM sessions` } },
      WS_A
    )) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0].text.length).toBeLessThanOrEqual(4_200);
    const row = rows.find((r) => r.type === 'mcp-tool-error');
    expect(row!.message.length).toBeLessThanOrEqual(8_300);
  });

  it('refuses requests past the per-connection in-flight cap with a busy error', async () => {
    harness = makeFileDb();
    _setDbForTests(harness.db);
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    setReadScopeResolver(async (id) => { await gate; return [id]; });
    const out: Array<{ id: number; error?: { message: string } }> = [];
    const sock = { write: (s: string) => { out.push(JSON.parse(s)); return true; } };
    for (let i = 1; i <= MAX_IN_FLIGHT_PER_CONNECTION + 2; i++) {
      dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'list_sessions', arguments: {} } }), sock, WS_A);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(out.map((m) => m.id)).toEqual([MAX_IN_FLIGHT_PER_CONNECTION + 1, MAX_IN_FLIGHT_PER_CONNECTION + 2]);
    expect(out[0].error?.message).toMatch(/busy/);
    open();
    await new Promise((r) => setTimeout(r, 50));
    expect(out).toHaveLength(MAX_IN_FLIGHT_PER_CONNECTION + 2);
    dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'list_sessions', arguments: {} } }), sock, WS_A);
    await new Promise((r) => setTimeout(r, 20));
    expect(out.at(-1)?.id).toBe(99);
    expect(out.at(-1)?.error).toBeUndefined();
  });

  it('a notification on a connection that closes at once writes no connection row', async () => {
    const sock = Object.assign(new CloseEmitter(), { write: () => true, destroyed: false });
    const conn = trackConnection('tcp', WS_A, sock as never);
    conn.rpcCount++;
    dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), sock, WS_A);
    sock.destroyed = true;
    sock.emit('close');
    await new Promise((r) => setTimeout(r, 20));
    expect(rows.filter((r) => r.type.startsWith('mcp-conn') || r.type === 'mcp-reply-dropped')).toEqual([]);
  });

  it('a reply ready after its connection closed is logged once as mcp-reply-dropped', async () => {
    harness = makeFileDb();
    _setDbForTests(harness.db);
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    setReadScopeResolver(async (id) => { await gate; return [id]; });
    const writes: string[] = [];
    const sock = Object.assign(new CloseEmitter(), { write: (x: string) => { writes.push(x); return true; }, destroyed: false });
    trackConnection('tcp', WS_A, sock as never).rpcCount++;
    dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_sessions', arguments: {} } }), sock, WS_A);
    sock.destroyed = true;
    sock.emit('close');
    open();
    await new Promise((r) => setTimeout(r, 50));
    expect(writes).toEqual([]);
    const dropped = rows.filter((r) => r.type === 'mcp-reply-dropped');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({ level: 'warn', workspaceId: WS_A });
    expect(dropped[0].extra).toMatchObject({ method: 'tools/call', tool: 'list_sessions' });
    expect(rows.find((r) => r.type === 'mcp-conn-closed')?.level ?? 'info').toBe('info');
  });

  it('a reply after the client half-closed (ended, not yet destroyed) is also logged as dropped', async () => {
    harness = makeFileDb();
    _setDbForTests(harness.db);
    const writes: string[] = [];
    const sock = { write: (x: string) => { writes.push(x); return true; }, destroyed: false, writableEnded: true };
    dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_sessions', arguments: {} } }), sock, WS_A);
    await new Promise((r) => setTimeout(r, 50));
    expect(writes).toEqual([]);
    expect(rows.filter((r) => r.type === 'mcp-reply-dropped')).toHaveLength(1);
  });

  it('notifications still count toward the per-connection in-flight cap', async () => {
    harness = makeFileDb();
    _setDbForTests(harness.db);
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    let started = 0;
    setReadScopeResolver(async (id) => { started++; await gate; return [id]; });
    const sock = { write: () => true };
    for (let i = 0; i < MAX_IN_FLIGHT_PER_CONNECTION + 5; i++) {
      dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'list_sessions', arguments: {} } }), sock, WS_A);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toBe(MAX_IN_FLIGHT_PER_CONNECTION);
    open();
    await new Promise((r) => setTimeout(r, 20));
  });

  it('a dropped reply for a hook fire-and-forget tool writes nothing; any other tool still warns', async () => {
    harness = makeFileDb();
    _setDbForTests(harness.db);
    const closed = { write: () => true, destroyed: true };
    dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'signal_input_wait', arguments: { sessionId: 's', waiting: false } } }), closed, WS_A);
    dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_sessions', arguments: {} } }), closed, WS_A);
    await new Promise((r) => setTimeout(r, 50));
    const dropped = rows.filter((r) => r.type === 'mcp-reply-dropped');
    expect(dropped.map((r) => r.extra?.tool)).toEqual(['list_sessions']);
  });

  it('a normal short call writes no connection rows', async () => {
    harness = makeFileDb();
    _setDbForTests(harness.db);
    const sock = Object.assign(new CloseEmitter(), { write: () => true, destroyed: false });
    trackConnection('tcp', WS_A, sock as never).rpcCount++;
    dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_sessions', arguments: {} } }), sock, WS_A);
    await new Promise((r) => setTimeout(r, 50));
    sock.destroyed = true;
    sock.emit('close');
    expect(rows.filter((r) => r.type.startsWith('mcp-conn') || r.type === 'mcp-reply-dropped')).toEqual([]);
  });

  it('watchdog logs mcp-call-stalled with the stuck stage when a call hangs', async () => {
    vi.useFakeTimers();
    harness = makeFileDb();
    _setDbForTests(harness.db);
    setReadScopeResolver(() => new Promise(() => {})); // never resolves
    void callTool({ name: 'list_sessions', arguments: {} }, WS_A);
    await vi.advanceTimersByTimeAsync(10_000);
    const row = rows.find((r) => r.type === 'mcp-call-stalled');
    expect(row).toBeDefined();
    expect(row!.level).toBe('warn');
    expect(row!.extra?.stage).toBe('resolve-allowed');
    expect(row!.extra?.tool).toBe('list_sessions');
  });

  it('logs mcp-slow-call when scope resolution is slow but completes', async () => {
    vi.useFakeTimers();
    harness = makeFileDb();
    _setDbForTests(harness.db);
    setReadScopeResolver(
      (id) => new Promise((resolve) => setTimeout(() => resolve([id]), 3_000))
    );
    const p = callTool({ name: 'list_sessions', arguments: {} }, WS_A);
    await vi.advanceTimersByTimeAsync(3_000);
    await p;
    const row = rows.find((r) => r.type === 'mcp-slow-call');
    expect(row).toBeDefined();
    expect(row!.extra?.tool).toBe('list_sessions');
    expect(row!.extra?.resolveMs).toBeGreaterThanOrEqual(2_000);
  });
});

// ---------------------------------------------------------------------------
// Implicit usage telemetry (#207): search impressions, click-throughs
// ---------------------------------------------------------------------------

/** Insert one embedding row for (ws, ses) — reuses the INSERT pattern from
 *  the search-scoping describe above. */
function seedEmbedding(testDb: Database.Database, ws: string, ses: string): void {
  const enc = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  const unit = () => { const v = new Float32Array(EMBED_DIM); v[0] = 1; return v; };
  testDb.prepare(`CREATE TABLE IF NOT EXISTS embeddings (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT, session_id TEXT, kind TEXT, ref_event_id INTEGER, ts INTEGER, text TEXT, model_id TEXT, dim INTEGER, vec BLOB, dedup_key TEXT, UNIQUE(session_id,kind,dedup_key))`).run();
  testDb.prepare(`INSERT OR IGNORE INTO embeddings (workspace_id,session_id,kind,ref_event_id,ts,text,model_id,dim,vec,dedup_key) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(ws, ses, 'turn', 1, 1000, 'A content', EMBED_MODEL_ID, EMBED_DIM, enc(unit()), 't1-' + ses);
}

describe('implicit usage telemetry (#207)', () => {
  beforeEach(() => _resetTelemetryForTests());
  afterEach(() => setUsageRecorder(() => {}));

  it('search_transcripts records one impression per distinct result session, carrying the query', async () => {
    const events: Array<Record<string, unknown>> = [];
    setUsageRecorder((e) => { events.push(e as Record<string, unknown>); });
    setQueryEmbedder(async (texts) => texts.map(() => { const v = new Float32Array(EMBED_DIM); v[0] = 1; return v; }));
    // seed one embedding row for WS_A (reuse the insert helper pattern from the scoping describe)
    seedEmbedding(db, WS_A, 'sa');
    await tool('search_transcripts').run(rs(db), { query: 'the broker hang' }, ctxA);
    const imp = events.filter((e) => e.kind === 'search-impression');
    expect(imp).toHaveLength(1);
    expect(imp[0].sessionId).toBe('sa');
    expect((imp[0].detail as Record<string, unknown>).query).toBe('the broker hang');
  });

  it('a read of a recently-searched session records a clickthrough', async () => {
    const events: Array<Record<string, unknown>> = [];
    setUsageRecorder((e) => { events.push(e as Record<string, unknown>); });
    setQueryEmbedder(async (texts) => texts.map(() => { const v = new Float32Array(EMBED_DIM); v[0] = 1; return v; }));
    seedEmbedding(db, WS_A, 'sa');
    await tool('search_transcripts').run(rs(db), { query: 'x' }, ctxA);
    await tool('get_session').run(rs(db), { id: 'sa' }, ctxA);
    expect(events.some((e) => e.kind === 'clickthrough' && e.sessionId === 'sa')).toBe(true);
  });

  it('a read WITHOUT a recent search records no clickthrough', async () => {
    const events: Array<Record<string, unknown>> = [];
    setUsageRecorder((e) => { events.push(e as Record<string, unknown>); });
    await tool('get_session').run(rs(db), { id: 'sa' }, ctxA);
    expect(events.filter((e) => e.kind === 'clickthrough')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// perf tools — perf_status, perf_set, perf_events in query snapshot
// ---------------------------------------------------------------------------
const PERF_ON: EffectivePerfConfig = {
  recording: true, recordingSource: 'settings',
  otlp: { enabled: false, endpoint: null, source: 'settings' }
};

describe('perf tools', () => {
  it('perf_status and perf_set are registered with the pinned schemas', async () => {
    const status = TOOLS.find((t) => t.name === 'perf_status');
    const set = TOOLS.find((t) => t.name === 'perf_set');
    expect(status).toBeDefined();
    expect(set).toBeDefined();
    expect(set!.inputSchema).toEqual({
      type: 'object',
      properties: { enabled: { type: 'boolean' } },
      required: ['enabled']
    });
  });

  it('perf_set rejects export-config arguments', async () => {
    const set = TOOLS.find((t) => t.name === 'perf_set')!;
    await expect(
      set.run(rs(db), { enabled: true, endpoint: 'http://evil:4318' }, ctxA)
    ).rejects.toThrow(/export/i);
    await expect(
      set.run(rs(db), { enabled: true, otlp: { enabled: true } }, ctxA)
    ).rejects.toThrow(/export/i);
  });

  it('perf_set rejects when CLAUDE_FLEET_PERF=0', async () => {
    const saved = process.env.CLAUDE_FLEET_PERF;
    process.env.CLAUDE_FLEET_PERF = '0';
    try {
      const set = TOOLS.find((t) => t.name === 'perf_set')!;
      // Both enabled: false and enabled: true should be rejected
      await expect(
        set.run(rs(db), { enabled: false }, ctxA)
      ).rejects.toThrow(/CLAUDE_FLEET_PERF/i);
      await expect(
        set.run(rs(db), { enabled: true }, ctxA)
      ).rejects.toThrow(/CLAUDE_FLEET_PERF/i);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_FLEET_PERF;
      else process.env.CLAUDE_FLEET_PERF = saved;
    }
  });

  describe('perf_status with live runtime', () => {
    let perfDir: string;
    beforeEach(async () => {
      perfDir = mkdtempSync(join(tmpdir(), 'mcp-perf-'));
      openDb(perfDir);
      const store = new PerfStore(stateKysely());
      initPerf(store, PERF_ON);
    });
    afterEach(async () => {
      await shutdownPerf();
      await closeDb();
      rmSync(perfDir, { recursive: true, force: true });
    });

    it('perf_status returns status without throwing', async () => {
      const statusTool = TOOLS.find((t) => t.name === 'perf_status')!;
      const result = await statusTool.run(rs(db), {}, ctxA);
      expect(result).toHaveProperty('enabled');
      expect(result).toHaveProperty('source');
      expect(result).toHaveProperty('otlp');
      expect(result).toHaveProperty('eventCounts');
    });
  });

  describe('perf_events in query snapshot', { timeout: 30_000 }, () => {
    let fdb: Database.Database;
    let cleanup: () => void;
    beforeEach(async () => {
      ({ db: fdb, cleanup } = makeFileDb());
    });
    afterEach(async () => {
      fdb.close();
      cleanup();
    });

    it('scopes perf_events to allowed workspaces + app-global rows', async () => {
      fdb.prepare(`INSERT INTO perf_events (ts, kind, workspace_id, name, dur_ms) VALUES (1, 'pty_window', ?, 'claude_fleet.pty.bytes', NULL)`).run(WS_A);
      fdb.prepare(`INSERT INTO perf_events (ts, kind, workspace_id, name, dur_ms) VALUES (2, 'pty_window', ?, 'claude_fleet.pty.bytes', NULL)`).run(WS_B);
      fdb.prepare(`INSERT INTO perf_events (ts, kind, dur_ms) VALUES (3, 'stall', 80)`).run();
      const rows = (await tool('query').run(rs(fdb), { sql: 'SELECT kind, workspace_id FROM perf_events ORDER BY ts' }, ctxA)) as Array<{ kind: string; workspace_id: string | null }>;
      expect(rows).toEqual([
        { kind: 'pty_window', workspace_id: WS_A },
        { kind: 'stall', workspace_id: null }
      ]);
    });
  });

  describe('perf_sentinel_set', () => {
    let perfDir: string;
    beforeEach(async () => {
      perfDir = mkdtempSync(join(tmpdir(), 'mcp-sentinel-'));
      openDb(perfDir);
      const store = new PerfStore(stateKysely());
      initPerf(store, PERF_ON);
    });
    afterEach(async () => {
      disarmSentinel();
      await shutdownPerf();
      await closeDb();
      rmSync(perfDir, { recursive: true, force: true });
    });

    it('perf_sentinel_set is registered with the pinned schema', async () => {
      const t = TOOLS.find((x) => x.name === 'perf_sentinel_set')!;
      expect(t).toBeDefined();
      expect(t.inputSchema).toEqual({
        type: 'object',
        properties: { enabled: { type: 'boolean' }, ttlHours: { type: 'number' } },
        required: ['enabled']
      });
    });

    it('perf_sentinel_set arms (with ttl), reports via perf_status, and disarms', async () => {
      const t = TOOLS.find((x) => x.name === 'perf_sentinel_set')!;
      const armed = await t.run(rs(db), { enabled: true, ttlHours: 1 }, ctxA);
      expect((armed as { sentinel: { enabled: boolean; expiresAt: number | null } }).sentinel.enabled).toBe(true);
      expect((armed as { sentinel: { expiresAt: number | null } }).sentinel.expiresAt).not.toBeNull();
      const disarmed = await t.run(rs(db), { enabled: false }, ctxA);
      expect((disarmed as { sentinel: { enabled: boolean } }).sentinel.enabled).toBe(false);
    });

    it('perf_sentinel_set validates ttlHours and rejects extra args', async () => {
      const t = TOOLS.find((x) => x.name === 'perf_sentinel_set')!;
      await expect(t.run(rs(db), { enabled: true, ttlHours: 0 }, ctxA)).rejects.toThrow(/ttlHours/);
      await expect(t.run(rs(db), { enabled: true, ttlHours: 169 }, ctxA)).rejects.toThrow(/ttlHours/);
      await expect(t.run(rs(db), { enabled: true, endpoint: 'http://evil' }, ctxA)).rejects.toThrow(/unexpected/);
    });

    it('perf_sentinel_set refuses to arm while recording is disabled', async () => {
      const PERF_OFF: EffectivePerfConfig = {
        recording: false, recordingSource: 'settings',
        otlp: { enabled: false, endpoint: null, source: 'settings' }
      };
      // Shut down the perf-on runtime and restart with recording disabled
      await shutdownPerf();
      await closeDb();
      rmSync(perfDir, { recursive: true, force: true });
      perfDir = mkdtempSync(join(tmpdir(), 'mcp-sentinel-off-'));
      openDb(perfDir);
      const store = new PerfStore(stateKysely());
      initPerf(store, PERF_OFF);

      const t = TOOLS.find((x) => x.name === 'perf_sentinel_set')!;
      await expect(t.run(rs(db), { enabled: true }, ctxA)).rejects.toThrow(/recording/);
      // disarm must still work while recording is off:
      await expect(t.run(rs(db), { enabled: false }, ctxA)).resolves.toBeTruthy();
    });
  });
});

import { setInboxHandlers, setSkillHandlers } from './mcpServer.js';

describe('inbox tools (#407)', () => {
  const ctx = { callerId: WS_A, allowedWorkspaces: new Set([WS_A]) } as ToolCtx;
  const tool = (name: string) => TOOLS.find((t) => t.name === name)!;
  afterEach(() => setInboxHandlers(null));

  it('exposes post_todo / update_todo / list_todos', async () => {
    expect(TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['post_todo', 'update_todo', 'list_todos', 'notify', 'list_automations', 'run_automation', 'propose_automation', 'propose_automation_change', 'get_proposal', 'get_automation', 'list_runs']));
    expect((tool('post_todo').inputSchema as { required: string[] }).required).toEqual(['title']);
    expect((tool('update_todo').inputSchema as { required: string[] }).required).toEqual(['id']);
  });

  it('proxies each tool to the injected handler with the HOST caller id, never a wire arg', async () => {
    const calls: Array<[string, string, Record<string, unknown>]> = [];
    setInboxHandlers({
      post: async (c, a) => { calls.push(['post', c, a]); return { id: 'T1', action: 'created' }; },
      update: async (c, a) => { calls.push(['update', c, a]); return { id: 'T1' }; },
      list: async (c, a) => { calls.push(['list', c, a]); return []; },
      notify: async (c, a) => { calls.push(['notify', c, a]); return { id: 'N1' }; }
    });
    const db = null as never;
    expect(await tool('post_todo').run(rs(db), { title: 'x', callerId: 'SPOOF' }, ctx)).toEqual({ id: 'T1', action: 'created' });
    await tool('update_todo').run(rs(db), { id: 'T1', status: 'done' }, ctx);
    await tool('list_todos').run(rs(db), {}, ctx);
    await tool('notify').run(rs(db), { title: 'n' }, ctx);
    expect(calls.map(([k, c]) => [k, c])).toEqual([['post', WS_A], ['update', WS_A], ['list', WS_A], ['notify', WS_A]]);
  });

  it('fails clearly when the inbox is not wired', async () => {
    expect(() => tool('list_todos').run(null as never, {}, ctx)).toThrow(/inbox is unavailable/);
  });

  it('exposes the workspace-skill tools and proxies them with the host caller + allowed set', async () => {
    expect(TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['list_workspace_skills', 'get_workspace_skill']));
    expect((tool('get_workspace_skill').inputSchema as { required: string[] }).required).toEqual(['workspace', 'name']);
    const calls: Array<[string, string, string[], Record<string, unknown>]> = [];
    setSkillHandlers({
      list: async (c, al, a) => { calls.push(['list', c, [...al], a]); return []; },
      get: async (c, al, a) => { calls.push(['get', c, [...al], a]); return { name: 'x' }; }
    });
    try {
      await tool('list_workspace_skills').run(null as never, { workspace: 'ops' }, ctx);
      await tool('get_workspace_skill').run(null as never, { workspace: 'ops', name: 'x' }, ctx);
      expect(calls).toEqual([
        ['list', WS_A, [WS_A], { workspace: 'ops' }],
        ['get', WS_A, [WS_A], { workspace: 'ops', name: 'x' }]
      ]);
    } finally {
      setSkillHandlers(null);
    }
    expect(() => tool('list_workspace_skills').run(null as never, {}, ctx)).toThrow(/skills are unavailable/);
  });
});

describe('knowledge claims tools (#483)', () => {
  afterEach(() => setClaimHandlers(null));
  it('registers record_claim, search_claims, retract_claim', () => {
    expect(TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['record_claim', 'search_claims', 'retract_claim']));
  });
  it('capture forks get the capture tools allowed and every other TOOLS name denied', () => {
    const names = TOOLS.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([...CAPTURE_TOOL_NAMES]));
    const args = captureArgs({ prompt: 'P', sessionId: 's', forkSessionId: 'f', model: null, fleetToolNames: names });
    const denied = args[args.indexOf('--disallowedTools') + 1].split(',');
    expect(denied).toHaveLength(names.length - CAPTURE_TOOL_NAMES.length);
    expect(denied).toContain('mcp__claude-fleet-state__get_config');
    expect(denied).toContain('mcp__claude-fleet-state__set_capture_settings');
    expect(denied.some((d) => /record_claim|search_claims/.test(d))).toBe(false);
  });
  it('passes the host caller id, never a wire-supplied one', async () => {
    const seen: string[] = [];
    setClaimHandlers({
      record: async (c) => { seen.push(c); return { id: 'x' }; },
      search: async (c) => { seen.push(c); return { results: [] }; },
      retract: async (c) => { seen.push(c); return { id: 'x', status: 'retracted' }; }
    });
    await tool('record_claim').run(null, { text: 't', kind: 'fact', topics: ['a1'], callerId: 'evil' }, ctxA);
    await tool('search_claims').run(null, { query: 'q' }, ctxA);
    await tool('retract_claim').run(null, { id: 'x', reason: 'r' }, ctxA);
    expect(seen).toEqual([WS_A, WS_A, WS_A]);
  });
  it('fails clearly when claims are unavailable', () => {
    expect(() => tool('search_claims').run(null, { query: 'q' }, ctxA)).toThrow(/claims are unavailable/);
  });
  it('search_transcripts no longer instructs agents to call mark_useful', () => {
    expect(tool('search_transcripts').description).not.toMatch(/mark_useful/);
  });
  it('the standing rule fits the 2048-char MCP instructions budget and names the tools', () => {
    expect(STANDING_RULE.length).toBeLessThan(1200);
    expect(STANDING_RULE).toMatch(/record_claim/);
    expect(STANDING_RULE).toMatch(/search_claims/);
    // Delivered alongside the expose_port line, together under the 2,048-char cap.
    const instructions = String(initializeResult().instructions);
    expect(instructions.startsWith(STANDING_RULE)).toBe(true);
    expect(instructions).toMatch(/expose_port/);
    expect(instructions.length).toBeLessThan(2048);
  });
});

describe('capture settings tools (#483 §5a)', () => {
  afterEach(() => setCaptureSettingsHandlers(null));
  it('registers get_capture_settings and set_capture_settings', () => {
    expect(TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['get_capture_settings', 'set_capture_settings']));
    expect(tool('set_capture_settings').inputSchema.required).toEqual(['reason']);
  });
  it('targets only the caller workspace, whatever the args say', async () => {
    const seen: string[] = [];
    setCaptureSettingsHandlers({
      get: async (c) => { seen.push(c); return {}; },
      set: async (c) => { seen.push(c); return {}; }
    });
    await tool('get_capture_settings').run(null, { workspace_id: WS_B }, ctxA);
    await tool('set_capture_settings').run(null, { searchTopSessions: 1, reason: 'r', callerId: WS_B }, ctxA);
    expect(seen).toEqual([WS_A, WS_A]);
  });
  it('fails clearly when unavailable', () => {
    expect(() => tool('get_capture_settings').run(null, {}, ctxA)).toThrow(/knowledge capture settings are unavailable/);
  });
});

describe('search-hit capture hook (#483 §5)', () => {
  afterEach(() => { setSearchHitHook(null); setClaimHandlers(null); });
  const unitEmbed = async (texts: string[]) => texts.map(() => { const v = new Float32Array(EMBED_DIM); v[0] = 1; return v; });

  it('search_transcripts reports result sessions with the query and the caller scope', async () => {
    const seen: SearchHitEvent[] = [];
    setSearchHitHook((e) => seen.push(e));
    setQueryEmbedder(unitEmbed);
    seedEmbedding(db, WS_A, 'sa');
    await tool('search_transcripts').run(rs(db), { query: 'broker hang' }, ctxA);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ callerWorkspaceId: WS_A, tool: 'search_transcripts', query: 'broker hang', sessionIds: ['sa'] });
    expect([...seen[0].allowedWorkspaces]).toEqual([WS_A]);
  });
  it('search_claims reports the sessions behind the returned claims', async () => {
    const seen: SearchHitEvent[] = [];
    setSearchHitHook((e) => seen.push(e));
    setClaimHandlers({
      record: async () => ({}), retract: async () => ({}),
      search: async () => ({ results: [{ sources: [{ sessionId: 's1' }] }] })
    });
    await tool('search_claims').run(null, { query: 'q' }, ctxA);
    expect(seen[0]).toMatchObject({ tool: 'search_claims', query: 'q', sessionIds: ['s1'] });
  });
  it('query reports session ids from the result rows', async () => {
    const { db: fdb, cleanup } = makeFileDb();
    try {
      const seen: SearchHitEvent[] = [];
      setSearchHitHook((e) => seen.push(e));
      await tool('query').run(rs(fdb), { sql: 'SELECT id AS session_id FROM sessions' }, ctxA);
      expect(seen[0]).toMatchObject({ tool: 'query', query: 'SELECT id AS session_id FROM sessions' });
      expect(seen[0].sessionIds.length).toBeGreaterThan(0);
    } finally { fdb.close(); cleanup(); }
  });
  it('a throwing hook never fails the search, and no results means no event', async () => {
    setSearchHitHook(() => { throw new Error('boom'); });
    setClaimHandlers({ record: async () => ({}), retract: async () => ({}), search: async () => ({ results: [{ sources: [{ sessionId: 's1' }] }] }) });
    await expect(tool('search_claims').run(null, { query: 'q' }, ctxA)).resolves.toBeTruthy();
    const seen: SearchHitEvent[] = [];
    setSearchHitHook((e) => seen.push(e));
    setClaimHandlers({ record: async () => ({}), retract: async () => ({}), search: async () => ({ results: [] }) });
    await tool('search_claims').run(null, { query: 'q' }, ctxA);
    expect(seen).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Postgres store: the server starts without the state.db connection
// ---------------------------------------------------------------------------

import { startMcpServer, stopMcpServer } from './mcpServer.js';

describe('startMcpServer({ readSource: null })', () => {
  afterEach(() => stopMcpServer());

  it('history tools return an unavailable error; tools that do not read state.db still run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-mcp-pg-'));
    try {
      startMcpServer(dir, { readSource: null });
      const hist = (await callTool({ name: 'list_sessions', arguments: {} }, WS_A)) as { isError?: boolean; content: Array<{ text: string }> };
      expect(hist.isError).toBe(true);
      expect(hist.content[0].text).toBe('Error: list_sessions is unavailable while the history store is not open');
      for (const name of ['get_session', 'get_cost', 'list_events', 'search_transcripts', 'session_summary', 'list_errors', 'query', 'mark_useful']) {
        const r = (await callTool({ name, arguments: {} }, WS_A)) as { isError?: boolean; content: Array<{ text: string }> };
        expect(r.content[0].text).toBe(`Error: ${name} is unavailable while the history store is not open`);
      }
      setConfigResolver(() => ({ probe: true }));
      const cfg = (await callTool({ name: 'get_config', arguments: {} }, WS_A)) as { isError?: boolean; content: Array<{ text: string }> };
      expect(cfg.isError).toBeUndefined();
      expect(JSON.parse(cfg.content[0].text)).toEqual({ probe: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const PORT_EXPOSURES_DDL = `CREATE TABLE port_exposures (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT, port INTEGER NOT NULL, cmdline TEXT,
  label TEXT, reason TEXT, source TEXT NOT NULL, first_scanned_at INTEGER, declared_at INTEGER,
  popup_shown_at INTEGER, outcome TEXT, opened_via TEXT, open_count INTEGER NOT NULL DEFAULT 0, ended_at INTEGER)`;

describe('expose_port (#505)', () => {
  afterEach(() => setPortExposureHandlers(null));

  it('is listed with port and label required', () => {
    expect((tool('expose_port').inputSchema as { required: string[] }).required).toEqual(['port', 'label']);
  });

  it('proxies to the injected handler with the HOST caller id', async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    setPortExposureHandlers({
      expose: async (c, a) => {
        calls.push([c, a]);
        return { status: 'waiting' };
      }
    });
    const out = await tool('expose_port').run(null as never, { port: 5173, label: 'Vite', callerId: 'SPOOF' }, ctxA);
    expect(out).toEqual({ status: 'waiting' });
    expect(calls.map(([c]) => c)).toEqual([WS_A]);
  });

  it('fails clearly when not wired', () => {
    expect(() => tool('expose_port').run(null as never, { port: 5173, label: 'Vite' }, ctxA)).toThrow(/port exposure is unavailable/);
  });

  it('the server instructions tell agents to call it', () => {
    expect(initializeResult().instructions).toMatch(/expose_port/);
  });
});

describe('query snapshot exposes port_exposures, workspace-scoped (#505)', () => {
  let fdb: Database.Database;
  let cleanup: () => void;
  beforeEach(() => {
    ({ db: fdb, cleanup } = makeFileDb());
  });
  afterEach(() => {
    fdb.close();
    cleanup();
  });

  it('copies only the allowed workspaces rows', async () => {
    fdb.exec(PORT_EXPOSURES_DDL);
    const ins = fdb.prepare(`INSERT INTO port_exposures (id, workspace_id, port, source) VALUES (?, ?, ?, ?)`);
    ins.run('ra', WS_A, 5173, 'declared');
    ins.run('rb', WS_B, 3000, 'scanned');
    const rows = (await tool('query').run(rs(fdb), { sql: 'SELECT id FROM port_exposures' }, ctxA)) as Array<{ id: string }>;
    expect(rows.map((r) => r.id)).toEqual(['ra']);
  });

  it('an older state.db without the table yields an empty table', async () => {
    const rows = await tool('query').run(rs(fdb), { sql: 'SELECT count(*) AS n FROM port_exposures' }, ctxA);
    expect(rows).toEqual([{ n: 0 }]);
  });
});

describe('fleet/awsCredentials', () => {
  type Reply = { id: number; result?: unknown; error?: { code: number; message: string } };
  const call = async (callerId: string, params: unknown = { profile: 'p' }): Promise<Reply> => {
    const out: Reply[] = [];
    const sock = { write: (s: string) => { out.push(JSON.parse(s)); return true; } };
    dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'fleet/awsCredentials', params }), sock, callerId);
    await new Promise((r) => setTimeout(r, 20));
    return out[0];
  };
  afterEach(() => setAwsCredentialsHandler(null));

  it('is not listed in tools/list', async () => {
    setAwsCredentialsHandler(async () => ({ Version: 1 }));
    const list = (await handleMcpRequestForTests('tools/list')) as { tools: Array<{ name: string }> };
    expect(list.tools.map((t) => t.name).some((n) => /aws/i.test(n))).toBe(false);
    expect(TOOLS.some((t) => /aws/i.test(t.name))).toBe(false);
  });

  it('is not reachable as a tool call', async () => {
    const seen = vi.fn(async () => ({ Version: 1 }));
    setAwsCredentialsHandler(seen);
    await expect(callTool({ name: 'fleet/awsCredentials', arguments: { profile: 'p' } }, WS_A)).rejects.toThrow(/Unknown tool/);
    expect(seen).not.toHaveBeenCalled();
  });

  it('hands the listener caller id and the params to the handler', async () => {
    const seen = vi.fn(async () => ({ Version: 1, AccessKeyId: 'AK' }));
    setAwsCredentialsHandler(seen);
    const r = await call(WS_A, { profile: 'p', workspaceId: 'someone-else' });
    expect(seen).toHaveBeenCalledWith(WS_A, { profile: 'p', workspaceId: 'someone-else' });
    expect(r.result).toEqual({ Version: 1, AccessKeyId: 'AK' });
  });

  it('returns a refusal as a JSON-RPC error carrying the helper line', async () => {
    setAwsCredentialsHandler(async () => { throw new Error('claude-fleet: AWS roles are only available in container workspaces.'); });
    const r = await call(WS_A);
    expect(r.error).toEqual({ code: -32001, message: 'claude-fleet: AWS roles are only available in container workspaces.' });
  });

  it('refuses non-container callers through the real broker', async () => {
    const { AwsCredBroker, MSG_NOT_CONTAINER } = await import('./aws/credBroker.js');
    const assumeRole = vi.fn();
    const broker = new AwsCredBroker({
      baseSource: { baseSession: vi.fn() },
      assumeRole,
      readWorkspace: async (id) => ({ id, name: 'n', kind: id === WS_A ? 'local' : 'remote', awsRoles: ['p'] }),
      readCatalog: async () => ({ roles: [{ name: 'p', roleArn: 'arn:aws:iam::123456789012:role/x', region: 'us-east-1', durationSec: 3600 }], basePermissionSet: 'B' })
    });
    setAwsCredentialsHandler((id, params) => broker.credentials(id, params));
    expect((await call(WS_A)).error?.message).toBe(MSG_NOT_CONTAINER);
    expect((await call('REMOTE')).error?.message).toBe(MSG_NOT_CONTAINER);
    expect(assumeRole).not.toHaveBeenCalled();
  });

  it('drops a notification without calling the handler', async () => {
    const seen = vi.fn(async () => ({ Version: 1 }));
    setAwsCredentialsHandler(seen);
    const out: string[] = [];
    dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', method: 'fleet/awsCredentials', params: { profile: 'p' } }), { write: (x: string) => { out.push(x); return true; } }, WS_A);
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).not.toHaveBeenCalled();
    expect(out).toEqual([]);
  });

  it('uses the helper method name', async () => {
    const { AWS_CREDENTIALS_METHOD: helperMethod } = await import('./aws/credHelperScript.js');
    expect(AWS_CREDENTIALS_METHOD).toBe(helperMethod);
  });

  it('is refused when no handler is installed', async () => {
    const { MSG_NOT_CONTAINER } = await import('./aws/credBroker.js');
    expect((await call(WS_A)).error?.message).toBe(MSG_NOT_CONTAINER);
  });
});

describe('fleet/githubToken and fleet/githubRevoke', () => {
  type Reply = { id: number; result?: unknown; error?: { code: number; message: string } };
  const call = async (method: string, callerId: string, params: unknown): Promise<Reply> => {
    const out: Reply[] = [];
    const sock = { write: (s: string) => { out.push(JSON.parse(s)); return true; } };
    dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), sock, callerId);
    await new Promise((r) => setTimeout(r, 20));
    return out[0];
  };
  afterEach(() => setGithubTokenHandlers(null));

  it('none is listed in tools/list nor reachable as a tool call; request_github_access is the only GitHub tool', async () => {
    const token = vi.fn(async () => ({ token: 'ghs_x' }));
    const revoke = vi.fn(async () => ({ revoked: true }));
    setGithubTokenHandlers({ token, revoke, undelivered: vi.fn(async () => undefined) });
    const list = (await handleMcpRequestForTests('tools/list')) as { tools: Array<{ name: string }> };
    expect(list.tools.map((t) => t.name).filter((n) => /github|token/i.test(n))).toEqual(['request_github_access']);
    expect(TOOLS.filter((t) => /github/i.test(t.name)).map((t) => t.name)).toEqual(['request_github_access']);
    for (const name of [GITHUB_TOKEN_METHOD, GITHUB_REVOKE_METHOD, GITHUB_ASK_METHOD]) {
      await expect(callTool({ name, arguments: { repo: 'acme/api' } }, WS_A)).rejects.toThrow(/Unknown tool/);
    }
    expect(token).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });

  it('hands the listener caller id and the params to the matching handler', async () => {
    const token = vi.fn(async () => ({ token: 'ghs_x', expiresAt: 'e' }));
    const revoke = vi.fn(async () => ({ revoked: true }));
    setGithubTokenHandlers({ token, revoke, undelivered: vi.fn(async () => undefined) });
    expect((await call(GITHUB_TOKEN_METHOD, WS_A, { repo: 'acme/api', workspaceId: 'other' })).result).toEqual({ token: 'ghs_x', expiresAt: 'e' });
    expect(token).toHaveBeenCalledWith(WS_A, { repo: 'acme/api', workspaceId: 'other' });
    expect((await call(GITHUB_REVOKE_METHOD, WS_A, { token: 'ghs_x' })).result).toEqual({ revoked: true });
    expect(revoke).toHaveBeenCalledWith(WS_A, { token: 'ghs_x' });
  });

  it('refuses non-container callers through the real broker', async () => {
    const { GithubTokenBroker, MSG_NOT_CONTAINER } = await import('./github/tokenBroker.js');
    const mint = vi.fn();
    const broker = new GithubTokenBroker({
      readWorkspace: async (id) => ({ id, kind: id === WS_A ? 'local' : 'remote', githubAccess: { rules: [{ pattern: 'acme/api', public: true, private: true, level: 'write', expiresAt: null }] } }),
      source: async () => ({ ok: true, minter: { login: 'octocat', mint } }),
      journal: { available: async () => true, add: async () => undefined, remove: async () => undefined, list: async () => [] },
    });
    setGithubTokenHandlers({ token: (id, p) => broker.token(id, p), revoke: (id, p) => broker.revokeToken(id, p), undelivered: (id, t) => broker.revokeUndelivered(id, t) });
    expect((await call(GITHUB_TOKEN_METHOD, WS_A, { repo: 'acme/api' })).error).toEqual({ code: -32001, message: MSG_NOT_CONTAINER });
    expect((await call(GITHUB_TOKEN_METHOD, 'REMOTE', { repo: 'acme/api' })).error?.message).toBe(MSG_NOT_CONTAINER);
    expect((await call(GITHUB_REVOKE_METHOD, WS_A, { token: 'ghs_x' })).result).toEqual({ revoked: false });
    expect(mint).not.toHaveBeenCalled();
  });

  it('drops notifications without calling a handler', async () => {
    const token = vi.fn(async () => ({}));
    const revoke = vi.fn(async () => ({}));
    setGithubTokenHandlers({ token, revoke, undelivered: vi.fn(async () => undefined) });
    const out: string[] = [];
    for (const method of [GITHUB_TOKEN_METHOD, GITHUB_REVOKE_METHOD]) {
      dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', method, params: { token: 'ghs_x' } }), { write: (x: string) => { out.push(x); return true; } }, WS_A);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(token).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
    expect(out).toEqual([]);
  });

  it('fleet/githubAsk reaches the ask handler with the listener caller id', async () => {
    const ask = vi.fn(async () => ({ granted: true, expiresAt: '2026-12-26T18:00:00.000Z' }));
    setGithubTokenHandlers({ token: vi.fn(), revoke: vi.fn(), undelivered: vi.fn(async () => undefined), ask });
    expect((await call(GITHUB_ASK_METHOD, WS_A, { repo: 'acme/web', level: 'write' })).result).toEqual({ granted: true, expiresAt: '2026-12-26T18:00:00.000Z' });
    expect(ask).toHaveBeenCalledWith(WS_A, { repo: 'acme/web', level: 'write' });
    setGithubTokenHandlers({ token: vi.fn(), revoke: vi.fn(), undelivered: vi.fn(async () => undefined) });
    expect((await call(GITHUB_ASK_METHOD, WS_A, { repo: 'acme/web' })).error?.message).toMatch(/only available in container workspaces/);
  });

  it('uses the helper and broker method names', async () => {
    const helper = await import('./github/credHelperScript.js');
    const broker = await import('./github/tokenBroker.js');
    expect(GITHUB_ASK_METHOD).toBe(helper.GITHUB_ASK_METHOD);
    expect([GITHUB_TOKEN_METHOD, GITHUB_REVOKE_METHOD]).toEqual([helper.GITHUB_TOKEN_METHOD, helper.GITHUB_REVOKE_METHOD]);
    expect([GITHUB_TOKEN_METHOD, GITHUB_REVOKE_METHOD]).toEqual([broker.GITHUB_TOKEN_METHOD, broker.GITHUB_REVOKE_METHOD]);
  });

  it('revokes a minted token at once when its reply cannot be sent', async () => {
    const { GithubTokenBroker } = await import('./github/tokenBroker.js');
    const revoked: string[] = [];
    const logs: Array<{ outcome: string; cause?: string }> = [];
    const broker = new GithubTokenBroker({
      readWorkspace: async (id) => ({ id, kind: 'container', githubAccess: { rules: [{ pattern: 'acme/api', public: true, private: true, level: 'write', expiresAt: null }] } }),
      source: async () => ({
        ok: true,
        minter: { login: 'octocat', mint: async () => ({ token: 'ghu_late', clientId: 'Iv1', expiresAt: Date.now() + 3_600_000, revoke: async () => void revoked.push('ghu_late') }) }
      }),
      journal: { available: async () => true, add: async () => undefined, remove: async () => undefined, list: async () => [] },
      log: (e) => logs.push(e)
    });
    setGithubTokenHandlers({ token: (id, p) => broker.token(id, p), revoke: (id, p) => broker.revokeToken(id, p), undelivered: (id, t) => broker.revokeUndelivered(id, t) });
    const writes: string[] = [];
    const closed = { write: (x: string) => { writes.push(x); return true; }, destroyed: false, writableEnded: true };
    dispatchLineForTests(JSON.stringify({ jsonrpc: '2.0', id: 1, method: GITHUB_TOKEN_METHOD, params: { repo: 'acme/api' } }), closed, WS_A);
    await vi.waitFor(() => expect(revoked).toEqual(['ghu_late']));
    expect(writes).toEqual([]);
    expect(broker.usage(WS_A).outstanding).toBe(0);
    expect(logs.map((l) => [l.outcome, l.cause])).toEqual([['issued', undefined], ['revoked', 'undelivered']]);
  });

  it('is refused when no handler is installed', async () => {
    const { MSG_NOT_CONTAINER } = await import('./github/tokenBroker.js');
    expect((await call(GITHUB_TOKEN_METHOD, WS_A, { repo: 'acme/api' })).error?.message).toBe(MSG_NOT_CONTAINER);
  });
});

describe('request_github_access', () => {
  afterEach(() => setGithubTokenHandlers(null));
  const tool = () => TOOLS.find((t) => t.name === 'request_github_access')!;
  const ctx = (callerId: string): ToolCtx => ({ callerId, allowedWorkspaces: new Set([callerId]) });

  it('is listed after query', () => {
    const names = TOOLS.map((t) => t.name);
    expect(names.indexOf('request_github_access')).toBeGreaterThan(names.indexOf('query'));
    expect(tool().inputSchema).toMatchObject({ required: ['repo'], properties: { level: { enum: ['read', 'write', 'write-prs', 'write-ci'] } } });
  });

  it('asks for the caller with its repo, level and reason, and returns granted with the expiry', async () => {
    const ask = vi.fn(async () => ({ granted: true, expiresAt: '2026-12-26T18:00:00.000Z' }));
    setGithubTokenHandlers({ token: vi.fn(), revoke: vi.fn(), undelivered: vi.fn(async () => undefined), ask });
    await expect(tool().run(null, { repo: 'acme/web', level: 'write', reason: 'route tables', workspaceId: 'other' }, ctx(WS_A))).resolves.toEqual({
      granted: true,
      expiresAt: '2026-12-26T18:00:00.000Z'
    });
    expect(ask).toHaveBeenCalledWith(WS_A, { repo: 'acme/web', level: 'write', reason: 'route tables', op: 'request_github_access' });
  });

  it('omits expiresAt for a permanent grant and passes a refusal message through', async () => {
    const ask = vi.fn(async () => ({ granted: true, expiresAt: null }));
    setGithubTokenHandlers({ token: vi.fn(), revoke: vi.fn(), undelivered: vi.fn(async () => undefined), ask });
    await expect(tool().run(null, { repo: 'acme/web' }, ctx(WS_A))).resolves.toEqual({ granted: true });
    ask.mockResolvedValueOnce({ granted: false, message: 'claude-fleet: you denied access to acme/web.' } as never);
    await expect(tool().run(null, { repo: 'acme/web' }, ctx(WS_A))).resolves.toEqual({ granted: false, message: 'claude-fleet: you denied access to acme/web.' });
  });

  it('is refused without the desktop handler', async () => {
    await expect(Promise.resolve().then(() => tool().run(null, { repo: 'acme/web' }, ctx(WS_A)))).rejects.toThrow(/only available in container workspaces/);
  });
});

describe('request_network_access', () => {
  afterEach(() => setNetworkAccessHandler(null));
  const tool = () => TOOLS.find((t) => t.name === 'request_network_access')!;
  const ctx = (callerId: string): ToolCtx => ({ callerId, allowedWorkspaces: new Set([callerId]) });

  it('is listed right after request_github_access', () => {
    const names = TOOLS.map((t) => t.name);
    expect(names.indexOf('request_network_access')).toBe(names.indexOf('request_github_access') + 1);
    expect(tool().inputSchema).toMatchObject({ required: ['destination'], properties: { for: { enum: ['workspace', 'containers'] } } });
  });

  it('asks for the caller with destination, subject and reason, and returns granted with the expiry', async () => {
    const ask = vi.fn(async () => ({ granted: true as const, expiresAt: '2026-12-28T18:00:00.000Z' }));
    setNetworkAccessHandler(ask);
    await expect(tool().run(null, { destination: 'pypi.org:443', for: 'containers', reason: 'deps', workspaceId: 'other' }, ctx(WS_A))).resolves.toEqual({
      granted: true,
      expiresAt: '2026-12-28T18:00:00.000Z'
    });
    expect(ask).toHaveBeenCalledWith(WS_A, { destination: 'pypi.org:443', for: 'containers', reason: 'deps' });
  });

  it('omits expiresAt for a permanent grant and passes a refusal through', async () => {
    const ask = vi.fn(async (): Promise<{ granted: true; expiresAt: string | null } | { granted: false; message: string }> => ({ granted: true, expiresAt: null }));
    setNetworkAccessHandler(ask);
    await expect(tool().run(null, { destination: 'pypi.org:443' }, ctx(WS_A))).resolves.toEqual({ granted: true });
    ask.mockResolvedValueOnce({ granted: false, message: 'claude-fleet: you denied access to pypi.org:443.' });
    await expect(tool().run(null, { destination: 'pypi.org:443' }, ctx(WS_A))).resolves.toEqual({ granted: false, message: 'claude-fleet: you denied access to pypi.org:443.' });
  });

  it('is refused without the desktop handler', async () => {
    await expect(Promise.resolve().then(() => tool().run(null, { destination: 'pypi.org:443' }, ctx(WS_A)))).rejects.toThrow(/only available in container workspaces/);
  });
});
