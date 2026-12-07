import { afterEach, describe, expect, it } from 'vitest';
import { ingestLine, listSessionChapters, listSessions, sessionContextEvents } from './db.js';
import { openTestState, type TestState } from './store/testStore.js';

let st: TestState | null = null;
afterEach(async () => {
  await st?.close();
  st = null;
});

const iso = (ms: number): string => new Date(ms).toISOString();
const T0 = Date.parse('2026-01-01T00:00:00.000Z');

function turn(type: 'user' | 'assistant', i: number, text: string): string {
  return JSON.stringify({
    type,
    uuid: `${type}-${i}`,
    timestamp: iso(T0 + i * 1000),
    message: type === 'user' ? { role: 'user', content: text } : { role: 'assistant', content: [{ type: 'text', text }] }
  });
}

function chapter(i: number, fromS: number | null, summary: string, tags: string[] = []): string {
  return JSON.stringify({
    type: 'session-summary',
    uuid: `sum-${i}`,
    timestamp: iso(T0 + 100_000 + i * 1000),
    summary,
    tags,
    fromEventTs: fromS == null ? undefined : iso(T0 + fromS * 1000),
    toEventTs: fromS == null ? undefined : iso(T0 + (fromS + 1) * 1000)
  });
}

describe('session chapters', () => {
  it('counts distinct windows in sessions:list and reads de-duplicated chapters', async () => {
    st = await openTestState('cf-chapters-');
    await ingestLine('ws-a', 's1', turn('user', 1, 'hi'));
    await ingestLine('ws-a', 's1', chapter(1, 1, 'first take', ['a']));
    await ingestLine('ws-a', 's1', turn('user', 2, 'more'));
    await ingestLine('ws-a', 's1', chapter(2, 1, 'second take', ['b']));
    await ingestLine('ws-a', 's1', turn('user', 3, 'again'));
    await ingestLine('ws-a', 's1', chapter(3, 3, 'later window'));
    await ingestLine('ws-a', 's2', turn('user', 1, 'unsummarized'));

    const rows = new Map((await listSessions('ws-a')).map((r) => [r.id, r]));
    expect(rows.get('s1')).toMatchObject({ chapterCount: 2, lastSummaryAt: T0 + 103_000 });
    expect(rows.get('s2')).toMatchObject({ chapterCount: 0, lastSummaryAt: null });

    const chapters = await listSessionChapters('s1');
    expect(chapters.map((c) => [c.summary, c.tags, c.fromTs])).toEqual([
      ['second take', ['b'], T0 + 1000],
      ['later window', [], T0 + 3000]
    ]);
  });

  it('returns the turns around a timestamp', async () => {
    st = await openTestState('cf-context-');
    for (let i = 1; i <= 5; i++) await ingestLine('ws-a', 's1', turn(i % 2 ? 'user' : 'assistant', i, `t${i}`));
    const r = await sessionContextEvents('s1', T0 + 3000, 1);
    expect(r?.matchId).toBeTypeOf('number');
    expect(r?.events.map((e) => e.ts)).toEqual([T0 + 1000, T0 + 2000, T0 + 3000, T0 + 4000, T0 + 5000].slice(1, 4));
    expect(await sessionContextEvents('s1', T0 + 3500)).toBeNull();
  });
});
