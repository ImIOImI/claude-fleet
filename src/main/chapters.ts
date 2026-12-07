// Summary chapters as readers see them: the summarizer can re-write a window it
// already summarized (#648), so rows are de-duplicated by window on read.

export interface ChapterRow {
  id: number;
  from_ts: number | null;
  to_ts: number | null;
  summary: string;
  tags: string | null;
  model: string | null;
  generated_at: number;
}

export interface Chapter {
  fromTs: number | null;
  toTs: number | null;
  summary: string;
  tags: string[];
  model: string | null;
  generatedAt: number;
}

const keyOf = (r: ChapterRow): string => (r.from_ts == null ? `s:${r.summary}` : `t:${r.from_ts}`);

function parseTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

/** One chapter per window (newest generation wins), oldest window first. */
export function dedupeChapters(rows: readonly ChapterRow[]): Chapter[] {
  const best = new Map<string, ChapterRow>();
  for (const r of rows) {
    const k = keyOf(r);
    const cur = best.get(k);
    if (!cur || r.generated_at > cur.generated_at || (r.generated_at === cur.generated_at && r.id > cur.id)) best.set(k, r);
  }
  return [...best.values()]
    .sort((a, b) => (a.from_ts ?? -Infinity) - (b.from_ts ?? -Infinity) || a.id - b.id)
    .map((r) => ({
      fromTs: r.from_ts,
      toTs: r.to_ts,
      summary: r.summary,
      tags: parseTags(r.tags),
      model: r.model,
      generatedAt: r.generated_at
    }));
}
