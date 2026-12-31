// Two-speed polling for transcript dirs that deliver no change events (the
// \\wsl.localhost 9P share, #253). chokidar's usePolling stat()s every file
// and directory on one interval; with ~500 transcripts at 1.5 s that was
// ~300 stats/s over 9P around the clock (2026-12-29, 496 StatWatchers).
// Here only recently written .jsonl files are re-stat()ed at hotMs; a cold
// scan every coldMs re-lists the tree, finds new and deleted files, and
// promotes any old file that changed. A resumed old session therefore shows
// up within coldMs, then streams at hotMs.
//
// Emits the subset of chokidar's API the watchers use: add / change / unlink
// / error, add(dir), unwatch(dir), close(). Only files ending in `ext`
// (default .jsonl; peer status uses .json) are reported.

import { EventEmitter } from 'node:events';
import { readdir, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';

export const HOT_POLL_MS = 1500;
export const COLD_SCAN_MS = 30_000;
/** A file written in the last day is "live". */
export const HOT_WINDOW_MS = 24 * 3_600_000;

interface Seen { mtimeMs: number; size: number }

export class TieredPoller extends EventEmitter {
  private readonly dirs = new Set<string>();
  private readonly files = new Map<string, Seen>();
  private readonly hot = new Set<string>();
  private hotTimer: NodeJS.Timeout | null = null;
  private coldTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private scanning: Promise<void> | null = null;
  private hotRunning = false;
  private readonly hotMs: number;
  private readonly coldMs: number;
  private readonly hotWindowMs: number;
  private readonly depth: number;
  private readonly ext: string;

  constructor(o: { hotMs?: number; coldMs?: number; hotWindowMs?: number; depth?: number; ext?: string } = {}) {
    super();
    this.hotMs = o.hotMs ?? HOT_POLL_MS;
    this.coldMs = o.coldMs ?? COLD_SCAN_MS;
    this.hotWindowMs = o.hotWindowMs ?? HOT_WINDOW_MS;
    this.depth = o.depth ?? 2;
    this.ext = o.ext ?? '.jsonl';
  }

  add(dir: string): this {
    if (this.closed || this.dirs.has(dir)) return this;
    this.dirs.add(dir);
    this.ensureTimers();
    void this.coldScan(); // first sighting: report existing files as add
    return this;
  }

  /** Stop polling `dir`; its files are forgotten without unlink events. */
  unwatch(dir: string): this {
    this.dirs.delete(dir);
    const prefix = dir + sep;
    for (const f of [...this.files.keys()]) {
      if (f.startsWith(prefix)) {
        this.files.delete(f);
        this.hot.delete(f);
      }
    }
    return this;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.hotTimer) clearInterval(this.hotTimer);
    if (this.coldTimer) clearInterval(this.coldTimer);
    this.hotTimer = this.coldTimer = null;
    await this.scanning;
    this.dirs.clear();
    this.files.clear();
    this.hot.clear();
  }

  /** Files currently tracked (diagnostics and tests). */
  watchedFileCount(): number {
    return this.files.size;
  }

  private ensureTimers(): void {
    if (this.hotTimer) return;
    this.hotTimer = setInterval(() => void this.hotPass(), this.hotMs);
    this.coldTimer = setInterval(() => void this.coldScan(), this.coldMs);
    this.hotTimer.unref();
    this.coldTimer.unref();
  }

  private coldScan(): Promise<void> {
    // One scan at a time: a slow 9P listing must not pile up behind itself.
    this.scanning ??= this.scanAll().finally(() => { this.scanning = null; });
    return this.scanning;
  }

  private async scanAll(): Promise<void> {
    for (const dir of [...this.dirs]) {
      const found = new Set<string>();
      await this.walk(dir, 0, found);
      if (this.closed || !this.dirs.has(dir)) continue; // unwatched mid-scan
      const prefix = dir + sep;
      for (const f of found) await this.check(f);
      for (const f of [...this.files.keys()]) {
        if (f.startsWith(prefix) && !found.has(f)) this.gone(f);
      }
    }
  }

  private async walk(dir: string, level: number, out: Set<string>): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // missing or unreadable: picked up on a later scan
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (level < this.depth) await this.walk(p, level + 1, out);
      } else if (e.name.endsWith(this.ext)) {
        out.add(p);
      }
    }
  }

  private async hotPass(): Promise<void> {
    if (this.hotRunning || this.hot.size === 0) return;
    this.hotRunning = true;
    try {
      for (const f of [...this.hot]) {
        if (this.closed) return;
        if (this.files.has(f)) await this.check(f);
      }
    } finally {
      this.hotRunning = false;
    }
  }

  private async check(f: string): Promise<void> {
    let st;
    try {
      st = await stat(f);
    } catch {
      if (this.files.has(f)) this.gone(f);
      return;
    }
    if (this.closed || !this.owned(f)) return;
    const prev = this.files.get(f);
    this.files.set(f, { mtimeMs: st.mtimeMs, size: st.size });
    const live = Date.now() - st.mtimeMs < this.hotWindowMs;
    if (live) this.hot.add(f);
    else this.hot.delete(f);
    if (!prev) this.emit('add', f);
    else if (prev.mtimeMs !== st.mtimeMs || prev.size !== st.size) {
      this.hot.add(f); // it just changed: keep it hot whatever its age
      this.emit('change', f);
    }
  }

  private gone(f: string): void {
    this.files.delete(f);
    this.hot.delete(f);
    this.emit('unlink', f);
  }

  private owned(f: string): boolean {
    for (const d of this.dirs) if (f.startsWith(d + sep)) return true;
    return false;
  }
}
