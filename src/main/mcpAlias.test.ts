import { describe, expect, it } from 'vitest';
import { ALIAS_REWRITER_SOURCE } from './mcpAlias';

type Rewriter = { noteRequest(line: string): void; rewriteResponse(line: string): string };
// The bridges embed this source verbatim; evaluate it the same way.
const make = new Function(`${ALIAS_REWRITER_SOURCE}; return makeAliasRewriter;`)() as (current: string, legacy: string) => Rewriter;

const rw = () => make('fleet-state', 'claude-fleet-state');
const out = (r: Rewriter, obj: unknown) => JSON.parse(r.rewriteResponse(JSON.stringify(obj)));

describe('alias rewriter (#368)', () => {
  it('appends a deprecation notice naming the new tool to a tools/call result', () => {
    const r = rw();
    r.noteRequest(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'post_todo', arguments: {} } }));
    const res = out(r, { jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: '{"ok":true}' }] } });
    expect(res.result.content[0]).toEqual({ type: 'text', text: '{"ok":true}' });
    expect(res.result.content[1].type).toBe('text');
    expect(res.result.content[1].text).toMatch(/deprecated/i);
    expect(res.result.content[1].text).toContain('mcp__fleet-state__post_todo');
  });

  it('notes the alias on a tools/call error too', () => {
    const r = rw();
    r.noteRequest(JSON.stringify({ jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: 'query' } }));
    const res = out(r, { jsonrpc: '2.0', id: 'a', error: { code: -32001, message: 'fleet: nope' } });
    expect(res.error.message).toMatch(/^fleet: nope/);
    expect(res.error.message).toContain('mcp__fleet-state__query');
  });

  it('marks every tool in tools/list as a deprecated alias of its new name', () => {
    const res = out(rw(), { jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'get_cost', description: 'Cost.' }, { name: 'notify' }] } });
    expect(res.result.tools[0].description).toMatch(/^\[Deprecated alias: use mcp__fleet-state__get_cost\] Cost\.$/);
    expect(res.result.tools[1].description).toContain('mcp__fleet-state__notify');
  });

  it('prepends the alias to the initialize instructions', () => {
    const res = out(rw(), { jsonrpc: '2.0', id: 0, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'fleet-state' }, instructions: 'Fleet knowledge.' } });
    expect(res.result.instructions).toMatch(/claude-fleet-state.*deprecated alias.*fleet-state/s);
    expect(res.result.instructions.endsWith('Fleet knowledge.')).toBe(true);
  });

  it('passes other responses, notifications and non-JSON through byte-for-byte', () => {
    const r = rw();
    const plain = '{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"x"}]}}';
    expect(r.rewriteResponse(plain)).toBe(plain); // id 3 was never a noted tools/call
    expect(r.rewriteResponse('{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}')).toBe('{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}');
    expect(r.rewriteResponse('not json')).toBe('not json');
  });

  it('notes each call once, so a resent response is not annotated twice', () => {
    const r = rw();
    r.noteRequest(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'notify' } }));
    const line = JSON.stringify({ jsonrpc: '2.0', id: 9, result: { content: [] } });
    expect(JSON.parse(r.rewriteResponse(line)).result.content).toHaveLength(1);
    expect(r.rewriteResponse(line)).toBe(line);
  });
});
