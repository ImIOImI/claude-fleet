// The conversation around a transcript-search turn result: nearby user and
// assistant text messages, tool calls, tool results, thinking and meta lines skipped.
import { extractText } from './transcriptIndexCore.js';

export interface ContextEvent {
  id: number;
  ts: number;
  type: string;
  raw: string;
}

export interface ContextMessage {
  role: 'user' | 'assistant';
  ts: number;
  text: string;
  isMatch: boolean;
}

export const CONTEXT_MAX_CHARS = 4000;
const clamp = (n: unknown, d: number): number =>
  typeof n === 'number' && Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 0), 5) : d;

function textOf(e: ContextEvent): string {
  try {
    const parsed = JSON.parse(e.raw) as { isMeta?: unknown; message?: unknown };
    if (parsed.isMeta === true) return '';
    return extractText(parsed.message);
  } catch {
    return '';
  }
}

/** Up to `before` text messages before the match and `after` after it (each 0–5,
 *  default 2). The match itself is always included when it has text. */
export function pickContext(events: readonly ContextEvent[], matchId: number, before?: unknown, after?: unknown): ContextMessage[] {
  const b = clamp(before, 2);
  const a = clamp(after, 2);
  const msgs = events
    .filter((e) => e.type === 'user' || e.type === 'assistant')
    .map((e) => ({ e, text: textOf(e) }))
    .filter((m) => m.text.length > 0 || m.e.id === matchId);
  const i = msgs.findIndex((m) => m.e.id === matchId);
  if (i < 0) return [];
  return msgs.slice(Math.max(0, i - b), i + a + 1).map((m) => ({
    role: m.e.type as 'user' | 'assistant',
    ts: m.e.ts,
    text: m.text.slice(0, CONTEXT_MAX_CHARS),
    isMatch: m.e.id === matchId
  }));
}
