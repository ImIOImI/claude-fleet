import { describe, expect, it } from 'vitest';
import { CONTEXT_MAX_CHARS, pickContext, type ContextEvent } from './sessionContext';

const ev = (id: number, type: string, message: unknown, extra: Record<string, unknown> = {}): ContextEvent => ({
  id, ts: id * 10, type, raw: JSON.stringify({ type, message, ...extra })
});
const text = (s: string) => ({ content: [{ type: 'text', text: s }] });
const tool = { content: [{ type: 'tool_use', name: 'Bash', input: {} }] };

const events: ContextEvent[] = [
  ev(1, 'user', { content: 'one' }),
  ev(2, 'assistant', text('two')),
  ev(3, 'assistant', tool),
  ev(4, 'user', { content: 'meta' }, { isMeta: true }),
  ev(5, 'user', { content: 'match' }),
  ev(6, 'assistant', { content: [{ type: 'thinking', thinking: 'hm' }] }),
  ev(7, 'assistant', text('seven')),
  ev(8, 'user', { content: 'eight' }),
  ev(9, 'assistant', text('nine'))
];

describe('pickContext', () => {
  it('takes two text messages each side, skipping tool, thinking and meta lines', () => {
    const out = pickContext(events, 5);
    expect(out.map((m) => m.text)).toEqual(['one', 'two', 'match', 'seven', 'eight']);
    expect(out.map((m) => m.isMatch)).toEqual([false, false, true, false, false]);
    expect(out[0]).toMatchObject({ role: 'user', ts: 10 });
  });

  it('clamps before/after to 0–5 and defaults non-numbers to 2', () => {
    expect(pickContext(events, 5, 0, 0).map((m) => m.text)).toEqual(['match']);
    expect(pickContext(events, 5, 99, 1).map((m) => m.text)).toEqual(['one', 'two', 'match', 'seven']);
    expect(pickContext(events, 5, 'x', -3).map((m) => m.text)).toEqual(['one', 'two', 'match']);
  });

  it('caps message text', () => {
    const long = [ev(1, 'user', { content: 'x'.repeat(CONTEXT_MAX_CHARS + 50) })];
    expect(pickContext(long, 1)[0].text).toHaveLength(CONTEXT_MAX_CHARS);
  });

  it('returns nothing when the match is not in the window', () => {
    expect(pickContext(events, 42)).toEqual([]);
  });
});
