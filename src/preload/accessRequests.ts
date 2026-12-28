// Shared by GitHub and network access requests (D260): the kinds, the grant
// durations the popup offers, and the countdown text.

export type AccessKind = 'github' | 'network';

export type AccessGrantDuration = '15m' | '1h' | '3h' | '8h' | '1d' | 'forever';
export const ACCESS_GRANT_DURATIONS: ReadonlyArray<{ value: AccessGrantDuration; label: string; ms: number | null }> = [
  { value: '15m', label: '15 min', ms: 15 * 60_000 },
  { value: '1h', label: '1 hour', ms: 60 * 60_000 },
  { value: '3h', label: '3 hours', ms: 3 * 60 * 60_000 },
  { value: '8h', label: '8 hours', ms: 8 * 60 * 60_000 },
  { value: '1d', label: '1 day', ms: 24 * 60 * 60_000 },
  { value: 'forever', label: 'Forever', ms: null }
];

export const isAccessGrantDuration = (v: unknown): v is AccessGrantDuration => ACCESS_GRANT_DURATIONS.some((d) => d.value === v);

export const durationMs = (d: AccessGrantDuration): number | null => ACCESS_GRANT_DURATIONS.find((x) => x.value === d)!.ms;

export const durationLabel = (d: AccessGrantDuration): string => ACCESS_GRANT_DURATIONS.find((x) => x.value === d)?.label ?? d;

/** "always", or the time left on a temporary grant. */
export function expiresLabel(r: { expiresAt: number | null }, now: number): string {
  if (r.expiresAt === null) return 'always';
  const m = Math.max(0, Math.ceil((r.expiresAt - now) / 60_000));
  if (m < 60) return `${m}m left`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m left`;
  return `${Math.floor(h / 24)}d ${h % 24}h left`;
}

/** m:ss until `at`. */
export function clockLeft(at: number, now: number): string {
  const s = Math.max(0, Math.ceil((at - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
