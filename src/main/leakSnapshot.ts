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
  label: 'baseline' | 'grown' | 'spike';
  externalMb: number;
  heapUsedMb: number;
  /** externalMb at the baseline (grown), or the recent floor the spike rose from (spike). */
  baselineExternalMb?: number;
  /** Live handles by type at the moment of a spike (spike only). */
  resources?: Record<string, number>;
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

/** Spikes: main's external memory jumps ~1-2 GB for a minute or two, several
 *  times an hour (2026-12-30), between the 60 s mem samples and the grown
 *  check. Poll external every 5 s and write one heap snapshot the moment it
 *  stands spikeMb above its floor over the last windowSamples readings, so the
 *  Buffers/ArrayBuffers retaining it are in the file. One per arm: each
 *  snapshot blocks main for seconds. */
const SPIKE_CHECK_MS = 5_000;
const SPIKE_MB = 500;
/** 2 min of 5 s readings: longer than a spike's ramp, shorter than its gap. */
const SPIKE_WINDOW_SAMPLES = 24;

export function startSpikeSnapshot(o: {
  outDir: string;
  onResult: (r: HeapSnapshotResult) => void;
  onError: (e: unknown) => void;
  checkIntervalMs?: number;
  spikeMb?: number;
  windowSamples?: number;
  /** Test seams. */
  readExternalMb?: () => number;
  readResources?: () => Record<string, number>;
  write?: (file: string) => void;
}): () => void {
  const readExternal = o.readExternalMb ?? (() => toMb(process.memoryUsage().external));
  const readResources = o.readResources ?? liveResources;
  const write = o.write ?? ((file: string) => { writeHeapSnapshot(file); });
  const spikeMb = o.spikeMb ?? SPIKE_MB;
  const windowSamples = o.windowSamples ?? SPIKE_WINDOW_SAMPLES;
  const recent: number[] = [];
  let failures = 0;
  const timer = setInterval(() => {
    const ext = readExternal();
    const floor = recent.length > 0 ? Math.min(...recent) : ext;
    recent.push(ext);
    if (recent.length > windowSamples) recent.shift();
    if (ext < floor + spikeMb) return;
    // Counts first: they're cheap and the snapshot itself allocates.
    const resources = readResources();
    const takenAt = Date.now();
    const file = join(o.outDir, `heap-${new Date(takenAt).toISOString().replace(/[:.]/g, '-')}-spike.heapsnapshot`);
    try {
      mkdirSync(o.outDir, { recursive: true });
      perfSpan('claude_fleet.perf.heap_snapshot', () => write(file), { label: 'spike' });
    } catch (e) {
      o.onError(e);
      if (++failures >= MAX_FAILURES) clearInterval(timer);
      return;
    }
    clearInterval(timer);
    o.onResult({
      takenAt, label: 'spike', externalMb: ext, heapUsedMb: toMb(process.memoryUsage().heapUsed),
      baselineExternalMb: floor, resources, durMs: Date.now() - takenAt, file
    });
    void prune(o.outDir).catch(() => undefined);
  }, o.checkIntervalMs ?? SPIKE_CHECK_MS);
  timer.unref();
  return () => clearInterval(timer);
}

function liveResources(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const t of process.getActiveResourcesInfo()) counts[t] = (counts[t] ?? 0) + 1;
  return counts;
}

async function prune(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const old = (await readdir(dir)).filter((f) => f.startsWith('heap-') && f.endsWith('.heapsnapshot')).sort().slice(0, -KEEP_FILES);
  await Promise.all(old.map((f) => unlink(join(dir, f)).catch(() => undefined)));
}
