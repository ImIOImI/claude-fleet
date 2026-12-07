import { describe, expect, it } from 'vitest';
import type { SearchHitItem } from '../../preload/federation';
import type { SessionChapter } from '../../preload/index';
import { chapterIndexForHit, chapterIndexForTs, chaptersMarkdown, groupHits, lastSummaryLabel, sessionCountLabel } from './drawerView';

const hit = (sessionId: string, text: string, origin = 'local'): SearchHitItem => ({
  origin, sessionId, workspaceId: 'w', workspaceName: 'ws', kind: 'turn', ts: 1, text, score: 0.5
});
const ch = (fromTs: number | null, toTs: number | null, summary = 's', tags: string[] = []): SessionChapter => ({
  fromTs, toTs, summary, tags, model: null, generatedAt: 0
});

describe('groupHits', () => {
  it('groups by origin and session in best-hit order', () => {
    const groups = groupHits([hit('a', '1'), hit('b', '2'), hit('a', '3'), hit('a', '4', 'host')]);
    expect(groups.map((g) => [g.key, g.hits.map((h) => h.text)])).toEqual([
      ['local:a', ['1', '3']],
      ['local:b', ['2']],
      ['host:a', ['4']]
    ]);
    expect(sessionCountLabel(groups)).toBe('4 matches in 3 sessions');
    expect(sessionCountLabel(groupHits([hit('a', '1')]))).toBe('1 match in 1 session');
  });
});

describe('chapterIndexForTs', () => {
  const chapters = [ch(100, 200), ch(300, 400), ch(null, null)];
  it('finds the containing chapter, else the nearest', () => {
    expect(chapterIndexForTs(chapters, 150)).toBe(0);
    expect(chapterIndexForTs(chapters, 260)).toBe(1);
    expect(chapterIndexForTs(chapters, 900)).toBe(1);
    expect(chapterIndexForTs(chapters, null)).toBe(-1);
    expect(chapterIndexForTs([], 5)).toBe(-1);
  });
  it('matches a summary hit by text first', () => {
    expect(chapterIndexForHit([ch(1, 2, 'x'), ch(3, 4, 'y')], { kind: 'summary', text: 'y', ts: 1 })).toBe(1);
  });
});

describe('chaptersMarkdown', () => {
  it('renders a heading per chapter with a tag line', () => {
    const md = chaptersMarkdown('T', [ch(1, 2, ' body ', ['a', 'b']), ch(3, 4, 'two')], (ms) => String(ms));
    expect(md).toBe('# T\n\n## 1 → 2\n\nbody\n\nTags: a, b\n\n## 3 → 4\n\ntwo\n');
  });
});

describe('lastSummaryLabel', () => {
  it('is null without chapters', () => {
    expect(lastSummaryLabel(null, 0)).toBeNull();
    expect(lastSummaryLabel(5, 0)).toBeNull();
    expect(lastSummaryLabel(Date.UTC(2026, 0, 2, 3, 4), 3)).toMatch(/^last summary \d{4}-\d\d-\d\d \d\d:\d\d · 3 ch$/);
  });
});
