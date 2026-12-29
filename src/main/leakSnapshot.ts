// Leak heap snapshots: while the stall sentinel is armed, write a baseline
// V8 heap snapshot once the app has settled, then a second one when main's
// external memory has grown growthMb past it. Diff the pair in Chrome
// DevTools (Memory → Comparison) to see which objects accumulated. External
// memory itself is not object-attributed, but its JS retainers (Buffers,
// sockets, closures) are — they show as a growing count between the two.
// writeHeapSnapshot blocks main for about a second per 100 MB of heap, so at
// most two are written per arm, each inside a perf span that self-attributes
// the stall it causes.

import { writeHeapSnapshot } from 'node:v8';
import { mkdir, readdir, unlink } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { perfSpan } from './perf.js';

/** After launch spikes settle and the boot work finishes. */
export const LEAK_BASELINE_DELAY_MS = 10 * 60_000;
const CHECK_INTERVAL_MS = 60_000;
/** ~12-16 h at the 2026-12 creep rate (4-6 MB/h): big enough to stand out in a diff. */
const GROWTH_MB = 64;
const KEEP_FILES = 4;
/** Consecutive failed writes before giving up (a full disk must not log every minute for days). */
const MAX_FAILURES = 3;

export interface HeapSnapshotResult {
  takenAt: number;
  label: 'baseline' | 'grown';
  externalMb: number;
  heapUsedMb: number;
  /** externalMb at the baseline (grown snapshots only). */
  baselineExternalMb?: number;
  durMs: number;
  file: string;
}

const toMb = (bytes: number) => Math.round((bytes / (1024 * 1024)) * 10) / 10;

/** Start watching; returns stop(). Never throws: errors go to onError and the
 *  pending snapshot is retried at the next check, up to MAX_FAILURES in a row. */
export function startLeakSnapshots(o: {
  outDir: string;
  onResult: (r: HeapSnapshotResult) => void;
  onError: (e: unknown) => void;
  baselineDelayMs?: number;
  checkIntervalMs?: number;
  growthMb?: number;
  /** Test seams. */
  readExternalMb?: () => number;
  write?: (file: string) => void;
}): () => void {
  const readExternal = o.readExternalMb ?? (() => toMb(process.memoryUsage().external));
  const write = o.write ?? ((file: string) => { writeHeapSnapshot(file); });
  const growthMb = o.growthMb ?? GROWTH_MB;
  let baseline: number | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let failures = 0;

  const take = (label: HeapSnapshotResult['label'], externalMb: number): boolean => {
    const takenAt = Date.now();
    const file = join(o.outDir, `heap-${new Date(takenAt).toISOString().replace(/[:.]/g, '-')}-${label}.heapsnapshot`);
    try {
      mkdirSync(o.outDir, { recursive: true });
      perfSpan('claude_fleet.perf.heap_snapshot', () => write(file), { label });
    } catch (e) {
      o.onError(e);
      if (++failures >= MAX_FAILURES) stop();
      return false;
    }
    failures = 0;
    o.onResult({
      takenAt, label, externalMb, heapUsedMb: toMb(process.memoryUsage().heapUsed),
      ...(label === 'grown' && baseline !== null ? { baselineExternalMb: baseline } : {}),
      durMs: Date.now() - takenAt, file
    });
    // A prune still running after stop() (disarm, quit) reports nothing.
    void prune(o.outDir).catch((e: unknown) => { if (!stopped) o.onError(e); });
    return true;
  };

  const check = (): void => {
    if (stopped) return;
    const ext = readExternal();
    if (baseline === null) {
      if (take('baseline', ext)) baseline = ext;
    } else if (ext >= baseline + growthMb) {
      if (take('grown', ext)) return stop(); // the pair is complete
    }
    if (stopped) return;
    timer = setTimeout(check, o.checkIntervalMs ?? CHECK_INTERVAL_MS);
    timer.unref();
  };

  const stop = (): void => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
  timer = setTimeout(check, o.baselineDelayMs ?? LEAK_BASELINE_DELAY_MS);
  timer.unref();
  return stop;
}

async function prune(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const old = (await readdir(dir)).filter((f) => f.startsWith('heap-') && f.endsWith('.heapsnapshot')).sort().slice(0, -KEEP_FILES);
  await Promise.all(old.map((f) => unlink(join(dir, f)).catch(() => undefined)));
}
