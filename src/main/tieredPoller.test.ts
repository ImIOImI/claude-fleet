import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TieredPoller } from './tieredPoller';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('TieredPoller', () => {
  let dir: string;
  let p: TieredPoller | null = null;
  let events: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tiered-'));
    events = [];
  });
  afterEach(async () => {
    await p?.close();
    p = null;
    rmSync(dir, { recursive: true, force: true });
  });

  function start(o: { hotMs?: number; coldMs?: number; hotWindowMs?: number; depth?: number } = {}) {
    p = new TieredPoller({ hotMs: o.hotMs ?? 20, coldMs: o.coldMs ?? 200, hotWindowMs: o.hotWindowMs ?? 60_000, depth: o.depth ?? 2 });
    p.on('add', (f) => events.push(`add ${f.slice(dir.length + 1)}`))
      .on('change', (f) => events.push(`change ${f.slice(dir.length + 1)}`))
      .on('unlink', (f) => events.push(`unlink ${f.slice(dir.length + 1)}`));
    p.add(dir);
    return p;
  }

  const old = (f: string) => { const t = new Date(Date.now() - 3 * 86_400_000); utimesSync(f, t, t); };

  it('reports existing .jsonl files as add on the first scan, to depth 2 only, ignoring other files', async () => {
    mkdirSync(join(dir, 'a', 'b', 'c'), { recursive: true });
    writeFileSync(join(dir, 'top.jsonl'), '');
    writeFileSync(join(dir, 'a', 'b', 'deep2.jsonl'), '');
    writeFileSync(join(dir, 'a', 'b', 'c', 'deep3.jsonl'), '');
    writeFileSync(join(dir, 'notes.txt'), '');
    start();
    await sleep(60);
    expect(events.sort()).toEqual(['add a/b/deep2.jsonl', 'add top.jsonl']);
  });

  it('a recently modified file is re-checked at the hot interval', async () => {
    const f = join(dir, 'live.jsonl');
    writeFileSync(f, 'x\n');
    start({ coldMs: 10_000 });
    await sleep(60);
    appendFileSync(f, 'y\n');
    await sleep(80);
    expect(events).toEqual(['add live.jsonl', 'change live.jsonl']);
  });

  it('an old file is only re-checked at the cold interval, then becomes hot once it changes', async () => {
    const f = join(dir, 'old.jsonl');
    writeFileSync(f, 'x\n');
    old(f);
    start({ coldMs: 300 });
    await sleep(60);
    appendFileSync(f, 'y\n'); // mtime now: but the poller only sees it at the next cold scan
    await sleep(100);
    expect(events).toEqual(['add old.jsonl']);
    await sleep(300);
    expect(events).toEqual(['add old.jsonl', 'change old.jsonl']);
    appendFileSync(f, 'z\n'); // hot now
    await sleep(80);
    expect(events).toEqual(['add old.jsonl', 'change old.jsonl', 'change old.jsonl']);
  });

  it('new files appear on the next cold scan; deleted files report unlink', async () => {
    const f = join(dir, 'gone.jsonl');
    writeFileSync(f, '');
    start({ coldMs: 100 });
    await sleep(40);
    writeFileSync(join(dir, 'new.jsonl'), '');
    rmSync(f);
    await sleep(200);
    expect(events).toContain('add new.jsonl');
    expect(events).toContain('unlink gone.jsonl');
  });

  it('unwatch(dir) drops its files silently; close() stops polling', async () => {
    const f = join(dir, 'live.jsonl');
    writeFileSync(f, '');
    start({ coldMs: 50 });
    await sleep(40);
    p!.unwatch(dir);
    appendFileSync(f, 'y\n');
    await sleep(120);
    expect(events).toEqual(['add live.jsonl']);
    expect(p!.watchedFileCount()).toBe(0);
  });

  it('ext selects which files it reports (peer-status .json files, not .jsonl)', async () => {
    writeFileSync(join(dir, '1234.json'), '{}');
    writeFileSync(join(dir, 'a.jsonl'), '');
    p = new TieredPoller({ hotMs: 20, coldMs: 200, depth: 0, ext: '.json' });
    p.on('add', (f) => events.push(`add ${f.slice(dir.length + 1)}`));
    p.add(dir);
    await sleep(60);
    expect(events).toEqual(['add 1234.json']);
  });

  it('a missing dir is not an error and is picked up once it exists', async () => {
    rmSync(dir, { recursive: true });
    start({ coldMs: 50 });
    await sleep(60);
    mkdirSync(dir);
    writeFileSync(join(dir, 'late.jsonl'), '');
    await sleep(120);
    expect(events).toEqual(['add late.jsonl']);
  });
});
