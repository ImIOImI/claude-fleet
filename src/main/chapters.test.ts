import { describe, expect, it } from 'vitest';
import { dedupeChapters, type ChapterRow } from './chapters';

const row = (o: Partial<ChapterRow> & { id: number }): ChapterRow => ({
  from_ts: null, to_ts: null, summary: 's', tags: null, model: null, generated_at: 0, ...o
});

describe('dedupeChapters', () => {
  it('keeps the newest generation of a re-summarized window', () => {
    const out = dedupeChapters([
      row({ id: 1, from_ts: 100, to_ts: 200, summary: 'old', generated_at: 10 }),
      row({ id: 5, from_ts: 100, to_ts: 250, summary: 'new', generated_at: 30 }),
      row({ id: 3, from_ts: 300, to_ts: 400, summary: 'b', generated_at: 20 })
    ]);
    expect(out.map((c) => c.summary)).toEqual(['new', 'b']);
    expect(out[0].toTs).toBe(250);
  });

  it('breaks a generated_at tie by the higher id', () => {
    const out = dedupeChapters([
      row({ id: 2, from_ts: 1, summary: 'x', generated_at: 5 }),
      row({ id: 9, from_ts: 1, summary: 'y', generated_at: 5 })
    ]);
    expect(out.map((c) => c.summary)).toEqual(['y']);
  });

  it('keys rows without from_ts on their text, ahead of timed windows', () => {
    const out = dedupeChapters([
      row({ id: 4, from_ts: 50, summary: 'timed', generated_at: 1 }),
      row({ id: 1, summary: 'legacy', generated_at: 1 }),
      row({ id: 2, summary: 'legacy', generated_at: 2 }),
      row({ id: 3, summary: 'other legacy', generated_at: 1 })
    ]);
    expect(out.map((c) => [c.summary, c.generatedAt])).toEqual([
      ['legacy', 2],
      ['other legacy', 1],
      ['timed', 1]
    ]);
  });

  it('parses tags and treats malformed JSON as untagged', () => {
    const out = dedupeChapters([
      row({ id: 1, from_ts: 1, tags: '["a", 2, "b"]' }),
      row({ id: 2, from_ts: 2, tags: '{nope' })
    ]);
    expect(out.map((c) => c.tags)).toEqual([['a', 'b'], []]);
  });
});
