// Stall CPU profiler: the boot profile's sampler, kept rolling while the stall
// sentinel is armed, so a main-thread block hours after launch is attributed
// to the function that ran. The V8 sampler thread sees what main executes
// while the event loop is blocked, but only from a profile already running
// when the block starts — hence rolling windows. Each window is analyzed when
// it closes; one holding a JS/GC block ≥ blockMinMs is written to
// <userData>/perf/stall-<iso>.cpuprofile and reported, the rest are dropped.
// OS starvation leaves no JS samples, so it never produces a block.

import { Session } from 'node:inspector';
import { join } from 'node:path';
import { analyzeProfile, writeProfileFile, type BootBlock, type CpuProfile } from './bootProfile.js';
import { perfSpan } from './perf.js';

export const STALL_PROFILE_WINDOW_MS = 30_000;
/** 10 ms: cheap enough to leave running for days, fine enough for ≥ 500 ms blocks. */
const SAMPLING_INTERVAL_US = 10_000;
const BLOCK_MIN_MS = 500;
const KEEP_FILES = 5;

export interface StallProfileResult {
  startedAt: number;
  windowMs: number;
  sampleCount: number;
  blocks: BootBlock[];
  file: string | null;
}

/** Start rolling windows; returns stop(). Never throws: errors go to onError. */
export function startStallProfiler(o: {
  outDir: string;
  onResult: (r: StallProfileResult) => void;
  onError: (e: unknown) => void;
  windowMs?: number;
  intervalUs?: number;
  blockMinMs?: number;
}): () => void {
  const session = new Session();
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let startedAt = Date.now();
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    try {
      session.disconnect(); // ends the profile too
    } catch {
      /* already gone */
    }
  };
  try {
    session.connect();
    session.post('Profiler.enable');
    session.post('Profiler.setSamplingInterval', { interval: o.intervalUs ?? SAMPLING_INTERVAL_US });
    session.post('Profiler.start');
  } catch (e) {
    stop();
    o.onError(e);
    return stop;
  }
  // Timer and inspector callbacks: a throw here would be an uncaught exception
  // in main, so a broken session ends the profiler instead.
  const fail = (e: unknown): void => {
    stop();
    o.onError(e);
  };
  const closeWindow = (): void => {
    try {
      session.post('Profiler.stop', (err, res) => {
        if (stopped) return;
        const windowStart = startedAt;
        try {
          startedAt = Date.now();
          session.post('Profiler.start');
        } catch (e) {
          return fail(e);
        }
        timer = setTimeout(closeWindow, o.windowMs ?? STALL_PROFILE_WINDOW_MS);
        timer.unref();
        if (err) return o.onError(err);
        keepIfBlocked(res.profile as unknown as CpuProfile, windowStart, o);
      });
    } catch (e) {
      fail(e);
    }
  };
  timer = setTimeout(closeWindow, o.windowMs ?? STALL_PROFILE_WINDOW_MS);
  timer.unref();
  return stop;
}

function keepIfBlocked(
  profile: CpuProfile,
  startedAt: number,
  o: { outDir: string; onResult: (r: StallProfileResult) => void; onError: (e: unknown) => void; blockMinMs?: number }
): void {
  let summary;
  try {
    // Sync on main: spanned so a slow analysis self-attributes.
    summary = perfSpan('claude_fleet.perf.stall_profile_analyze', () =>
      analyzeProfile(profile, { blockMinMs: o.blockMinMs ?? BLOCK_MIN_MS }));
  } catch (e) {
    return o.onError(e);
  }
  if (summary.blocks.length === 0) return;
  const { windowMs, sampleCount, blocks } = summary;
  const file = join(o.outDir, `stall-${new Date(startedAt).toISOString().replace(/[:.]/g, '-')}.cpuprofile`);
  void writeProfileFile(o.outDir, file, JSON.stringify(profile), 'stall', KEEP_FILES)
    .then(() => file, (e: unknown) => { o.onError(e); return null; })
    .then((written) => o.onResult({ startedAt, windowMs, sampleCount, blocks, file: written }));
}
