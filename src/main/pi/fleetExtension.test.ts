import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseIngestLine } from '../state/ingestParse.js';
import { parseTranscriptFilename } from '../state/transcriptPaths.js';
import { providerFromEnv, toTranscriptRecord, TranscriptWriter } from './fleetExtension.mjs';

const SID = '11111111-2222-4333-8444-555555555555';
const ctx = { sessionId: SID, cwd: '/repo' };
const ts = '2026-12-15T13:14:00.000Z';
const user = { type: 'message', id: 'a1', timestamp: ts, message: { role: 'user', content: 'fix m.py' } };
const assistant = {
  type: 'message', id: 'a2', timestamp: ts,
  message: {
    role: 'assistant', model: 'qwen4-35b', stopReason: 'toolUse',
    content: [
      { type: 'thinking', thinking: 'look first' },
      { type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'cat m.py' } }
    ],
    usage: { input: 1433, output: 112, cacheRead: 5, cacheWrite: 7 }
  }
};
const toolResult = {
  type: 'message', id: 'a3', timestamp: ts,
  message: { role: 'toolResult', toolCallId: 't1', toolName: 'bash', isError: true, content: [{ type: 'text', text: 'nope' }] }
};

describe('providerFromEnv', () => {
  const env = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8099', ANTHROPIC_MODEL: 'qwen4-35b', ANTHROPIC_AUTH_TOKEN: 'k' };
  it("maps fleet's endpoint env to a Pi provider", () => {
    const p = providerFromEnv({ ...env, CLAUDE_FLEET_CONTEXT_LENGTH: '65536' });
    expect(p).toMatchObject({ baseUrl: env.ANTHROPIC_BASE_URL, api: 'anthropic-messages', apiKey: 'k' });
    expect(p?.models[0]).toMatchObject({ id: 'qwen4-35b', contextWindow: 65536, maxTokens: 16384 });
  });
  it('falls back to a conservative context size when it is unset or invalid', () => {
    expect(providerFromEnv(env)?.models[0].contextWindow).toBe(32768);
    expect(providerFromEnv({ ...env, CLAUDE_FLEET_CONTEXT_LENGTH: 'x' })?.models[0].contextWindow).toBe(32768);
  });
  it('registers nothing without an endpoint', () => expect(providerFromEnv({})).toBeNull());
});

describe("transcript records survive fleet's real ingest parser", () => {
  const ingest = (e: unknown) => parseIngestLine(JSON.stringify(toTranscriptRecord(e, ctx)));
  it('user prompt', () => {
    const p = ingest(user);
    expect(p?.type).toBe('user');
    expect(p?.message?.content).toBe('fix m.py');
    expect(p?.ts).toBe(Date.parse(ts));
  });
  it('assistant turn: model, tokens and tool call', () => {
    expect(ingest(assistant)?.event).toMatchObject({
      type: 'assistant', model: 'qwen4-35b', input_tokens: 1433, output_tokens: 112,
      cache_read_input_tokens: 5, cache_creation_input_tokens: 7,
      tool_name: 'bash', tool_use_id: 't1', tool_input: 'cat m.py'
    });
  });
  it('tool result: matching id and error flag', () => {
    expect(ingest(toolResult)?.event).toMatchObject({ type: 'user', tool_use_id: 't1', tool_result_is_error: 1 });
  });
  it('skips the system prompt and non-message entries', () => {
    expect(toTranscriptRecord({ type: 'message', id: 's', timestamp: ts, message: { role: 'system', content: '' } }, ctx)).toBeNull();
    expect(toTranscriptRecord({ type: 'model_change', id: 'm', timestamp: ts }, ctx)).toBeNull();
  });
});

describe('TranscriptWriter', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'pi-tx-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const uuids = (f: string) =>
    readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l).uuid]; } catch { return []; } });

  it('writes <session>.jsonl where the watcher expects it, once per entry', () => {
    const w = new TranscriptWriter(join(dir, 'new'), SID, '/repo');
    w.sync([user]);
    w.sync([user, assistant]);
    expect(parseTranscriptFilename(w.file)).toEqual({ sessionId: SID, sidecar: false });
    expect(uuids(w.file)).toEqual([`${SID}:a1`, `${SID}:a2`]);
  });
  it('a resumed session appends only what is new', () => {
    new TranscriptWriter(dir, SID, '/repo').sync([user, assistant]);
    const w = new TranscriptWriter(dir, SID, '/repo');
    w.sync([user, assistant, toolResult]);
    expect(uuids(w.file)).toEqual([`${SID}:a1`, `${SID}:a2`, `${SID}:a3`]);
  });
  it('a torn last line does not swallow the next record', () => {
    const first = new TranscriptWriter(dir, SID, '/repo');
    first.sync([user]);
    appendFileSync(first.file, '{"uuid":"torn');
    new TranscriptWriter(dir, SID, '/repo').sync([user, assistant]);
    expect(uuids(first.file)).toEqual([`${SID}:a1`, `${SID}:a2`]);
  });
});
