// Pure view logic for the session summary drawer (SessionDrawer.tsx).
import type { SearchHitItem } from '../../preload/federation';
import type { SessionChapter } from '../../preload/index';

export interface HitGroup {
  key: string;
  origin: string;
  sessionId: string;
  workspaceName: string;
  hits: SearchHitItem[];
}

/** Hits grouped by session, groups in order of their best (first-seen) hit;
 *  hits keep their rank order inside a group. */
export function groupHits(hits: readonly SearchHitItem[]): HitGroup[] {
  const groups = new Map<string, HitGroup>();
  for (const h of hits) {
    const key = `${h.origin}:${h.sessionId}`;
    const g = groups.get(key);
    if (g) g.hits.push(h);
    else groups.set(key, { key, origin: h.origin, sessionId: h.sessionId, workspaceName: h.workspaceName, hits: [h] });
  }
  return [...groups.values()];
}

export function sessionCountLabel(groups: readonly HitGroup[]): string {
  const n = groups.reduce((a, g) => a + g.hits.length, 0);
  return `${n} match${n === 1 ? '' : 'es'} in ${groups.length} session${groups.length === 1 ? '' : 's'}`;
}

/** Index of the chapter whose [fromTs, toTs] contains `ts`, else the nearest by
 *  window edge; -1 when there are no chapters or `ts` is null. */
export function chapterIndexForTs(chapters: readonly SessionChapter[], ts: number | null): number {
  if (ts == null || chapters.length === 0) return -1;
  let best = -1;
  let bestDist = Infinity;
  chapters.forEach((c, i) => {
    const from = c.fromTs ?? c.toTs;
    const to = c.toTs ?? c.fromTs;
    if (from == null || to == null) return;
    const d = ts < from ? from - ts : ts > to ? ts - to : 0;
    if (d < bestDist) {
      best = i;
      bestDist = d;
    }
  });
  return best;
}

/** Chapter index for a summary hit: the chapter with the same text, else by time. */
export function chapterIndexForHit(chapters: readonly SessionChapter[], hit: Pick<SearchHitItem, 'kind' | 'text' | 'ts'>): number {
  if (hit.kind === 'summary') {
    const i = chapters.findIndex((c) => c.summary === hit.text);
    if (i >= 0) return i;
  }
  return chapterIndexForTs(chapters, hit.ts);
}

export function formatStamp(ms: number | null): string {
  if (ms == null) return '?';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function chaptersMarkdown(title: string, chapters: readonly SessionChapter[], fmt: (ms: number | null) => string = formatStamp): string {
  const parts = [`# ${title}`];
  for (const c of chapters) {
    parts.push(`## ${fmt(c.fromTs)} → ${fmt(c.toTs)}`, c.summary.trim());
    if (c.tags.length > 0) parts.push(`Tags: ${c.tags.join(', ')}`);
  }
  return `${parts.join('\n\n')}\n`;
}

export function lastSummaryLabel(lastSummaryAt: number | null | undefined, chapterCount: number | undefined): string | null {
  if (!chapterCount || lastSummaryAt == null) return null;
  return `last summary ${formatStamp(lastSummaryAt)} · ${chapterCount} ch`;
}
