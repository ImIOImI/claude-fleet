import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startLeakSnapshots, startSpikeSnapshot, type HeapSnapshotResult } from './leakSnapshot';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('startLeakSnapshots', () => {
  let dir: string;
  let stop: (() => void) | null = null;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'leaksnap-')); });
  afterEach(() => {
    stop?.();
    stop = null;
    rmSync(dir, { recursive: true, force: true });
  });

  function run(o: { externalMb: () => number; growthMb?: number }) {
    const results: HeapSnapshotResult[] = [];
    const written: string[] = [];
    stop = startLeakSnapshots({
      outDir: dir, baselineDelayMs: 30, checkIntervalMs: 10, growthMb: o.growthMb ?? 64,
      readExternalMb: o.externalMb,
      write: (file) => { written.push(file); writeFileSync(file, '{}'); },
      onResult: (r) => results.push(r), onError: (e) => { throw e; }
    });
    return { results, written };
  }

  it('takes a baseline after the delay, then one grown snapshot once external memory passes baseline + growthMb', async () => {
    let ext = 40;
    const { results, written } = run({ externalMb: () => ext });
    await sleep(15);
    expect(results).toHaveLength(0); // still inside the baseline delay
    await sleep(40);
    expect(results.map((r) => r.label)).toEqual(['baseline']);
    expect(results[0].externalMb).toBe(40);
    ext = 100; // +60: under the 64 MB threshold
    await sleep(40);
    expect(results).toHaveLength(1);
    ext = 105;
    await sleep(40);
    expect(results.map((r) => r.label)).toEqual(['baseline', 'grown']);
    expect(results[1]).toMatchObject({ externalMb: 105, baselineExternalMb: 40 });
    ext = 500; // done: never a third
    await sleep(40);
    expect(results).toHaveLength(2);
    expect(written).toHaveLength(2);
    expect(written[1]).toMatch(/heap-.*-grown\.heapsnapshot$/);
    expect(results[1].file).toBe(written[1]);
  });

  it('stop() before the baseline cancels everything', async () => {
    const { results } = run({ externalMb: () => 40 });
    stop!();
    stop = null;
    await sleep(60);
    expect(results).toHaveLength(0);
  });

  it('a prune still in flight when stop() runs never reports an error', async () => {
    const errors: unknown[] = [];
    stop = startLeakSnapshots({
      outDir: dir, baselineDelayMs: 0, checkIntervalMs: 60_000, readExternalMb: () => 40,
      write: (file) => writeFileSync(file, '{}'),
      onResult: () => {
        stop!(); // stopped before the async prune runs…
        rmSync(dir, { recursive: true, force: true });
        writeFileSync(dir, ''); // …and its directory is now a file, so the prune fails
      },
      onError: (e) => errors.push(e)
    });
    await sleep(60);
    rmSync(dir, { force: true });
    expect(errors).toEqual([]);
  });

  it('prunes to the newest 4 heap snapshots', async () => {
    for (let i = 1; i <= 4; i++) writeFileSync(join(dir, `heap-2020-01-0${i}-baseline.heapsnapshot`), '{}');
    let ext = 40;
    run({ externalMb: () => ext, growthMb: 1 });
    await sleep(50);
    ext = 50;
    await sleep(40);
    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(4);
    expect(files).not.toContain('heap-2020-01-01-baseline.heapsnapshot');
    expect(files).not.toContain('heap-2020-01-02-baseline.heapsnapshot');
  });

  it('a failing write is retried at the next check, then abandoned after 3 failures', async () => {
    const errors: unknown[] = [];
    let calls = 0;
    stop = startLeakSnapshots({
      outDir: dir, baselineDelayMs: 10, checkIntervalMs: 10, readExternalMb: () => 40,
      write: () => { calls++; throw new Error('disk full'); },
      onResult: () => {}, onError: (e) => errors.push(e)
    });
    await sleep(120);
    expect(calls).toBe(3);
    expect(errors).toHaveLength(3);
  });

  it('the default writer produces a real heap snapshot', async () => {
    const results: HeapSnapshotResult[] = [];
    stop = startLeakSnapshots({
      outDir: dir, baselineDelayMs: 0, checkIntervalMs: 60_000,
      onResult: (r) => results.push(r), onError: (e) => { throw e; }
    });
    for (let i = 0; i < 200 && results.length === 0; i++) await sleep(25);
    expect(results).toHaveLength(1);
    expect(statSync(results[0].file).size).toBeGreaterThan(1000);
    expect(results[0].durMs).toBeGreaterThanOrEqual(0);
  }, 20_000);
});

describe('startSpikeSnapshot', () => {
  let dir: string;
  let stop: (() => void) | null = null;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'spikesnap-')); });
  afterEach(() => {
    stop?.();
    stop = null;
    rmSync(dir, { recursive: true, force: true });
  });

  function run(ext: () => number, spikeMb = 500) {
    const results: HeapSnapshotResult[] = [];
    stop = startSpikeSnapshot({
      outDir: dir, checkIntervalMs: 10, windowSamples: 6, spikeMb,
      readExternalMb: ext, readResources: () => ({ Timeout: 2 }),
      write: (file) => writeFileSync(file, '{}'),
      onResult: (r) => results.push(r), onError: (e) => { throw e; }
    });
    return results;
  }

  it('takes one snapshot when external jumps spikeMb above the recent floor, then stops', async () => {
    let ext = 80;
    const results = run(() => ext);
    await sleep(60);
    ext = 400; // +320: not a spike
    await sleep(40);
    expect(results).toHaveLength(0);
    ext = 1050; // +970 over the 80 MB floor
    await sleep(40);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ label: 'spike', externalMb: 1050, baselineExternalMb: 80, resources: { Timeout: 2 } });
    expect(results[0].file).toMatch(/heap-.*-spike\.heapsnapshot$/);
    ext = 80;
    await sleep(30);
    ext = 2000; // a second spike in the same arm: no second snapshot
    await sleep(40);
    expect(results).toHaveLength(1);
  });

  it('a slow climb is not a spike: the floor tracks the last windowSamples readings', async () => {
    let ext = 80;
    const results = run(() => ext, 100);
    await sleep(30);
    for (let i = 0; i < 15; i++) {
      ext += 10; // ~10 MB per sample; a 6-sample window spans ≤ 60 MB < 100
      await sleep(12);
    }
    expect(results).toHaveLength(0);
  });

  it('stop() halts checking', async () => {
    let ext = 80;
    const results = run(() => ext);
    await sleep(30);
    stop!();
    stop = null;
    ext = 2000;
    await sleep(40);
    expect(results).toHaveLength(0);
  });
});
