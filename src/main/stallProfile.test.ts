import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startStallProfiler, type StallProfileResult } from './stallProfile';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function spinFor(ms: number): number {
  const end = Date.now() + ms;
  let x = 0;
  while (Date.now() < end) x += Math.sqrt(x + 1);
  return x;
}

describe('startStallProfiler (real inspector)', () => {
  let dir: string;
  let stop: (() => void) | null = null;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'stallprof-')); });
  afterEach(() => {
    stop?.();
    stop = null;
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a window that holds a main-thread block: summary row data, file written, old files pruned', async () => {
    for (let i = 1; i <= 5; i++) writeFileSync(join(dir, `stall-2020-01-0${i}.cpuprofile`), '{}');
    const results: StallProfileResult[] = [];
    stop = startStallProfiler({
      outDir: dir, windowMs: 600, intervalUs: 1000, blockMinMs: 200,
      onResult: (r) => results.push(r), onError: (e) => { throw e; }
    });
    await sleep(50);
    spinFor(350);
    await sleep(900);
    expect(results).toHaveLength(1);
    const r = results[0];
    expect(r.windowMs).toBeGreaterThan(0);
    expect(r.blocks[0].durMs).toBeGreaterThanOrEqual(200);
    expect(r.blocks[0].stack.some((f) => f.startsWith('spinFor '))).toBe(true);
    expect(r).not.toHaveProperty('seconds');
    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(5);
    expect(files).not.toContain('stall-2020-01-01.cpuprofile');
    expect(files).toContain(r.file!.split(/[\\/]/).pop());
  });

  it('drops idle windows and keeps rolling until stopped', async () => {
    const results: StallProfileResult[] = [];
    stop = startStallProfiler({
      outDir: dir, windowMs: 200, intervalUs: 1000, blockMinMs: 150,
      onResult: (r) => results.push(r), onError: (e) => { throw e; }
    });
    await sleep(500); // two idle windows
    expect(results).toHaveLength(0);
    spinFor(250); // the window after two restarts still profiles
    await sleep(450);
    expect(results.length).toBeGreaterThanOrEqual(1);
    stop();
    stop = null;
    const n = results.length;
    spinFor(250);
    await sleep(450);
    expect(results).toHaveLength(n);
    expect(readdirSync(dir)).toHaveLength(n);
  });
});
