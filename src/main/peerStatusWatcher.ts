// Watches claude's authoritative per-process status files and pushes an
// authoritative busy|idle|waiting snapshot to the renderer (#286).
//
// Claude writes `~/.claude/sessions/<pid>.json` for every session. Those files
// are host-reachable for every backend:
//   - container: `<userData>/state/<id>/.claude/sessions/` (the `.claude` bind,
//     docker.ts — the container's ~/.claude IS this host dir)
//   - local native: the host's real `~/.claude/sessions/`
//   - local WSL: `\\wsl.localhost\<distro>\<home>/.claude/sessions/` (polled,
//     like the transcript watcher — the 9P share delivers no inotify events)
// so a single host-side watcher covers everything with no broker-protocol change.
//
// Whole-file JSON (not offset-tailed like the transcript watcher): on every
// add/change we re-read the file and reparse. The reduced snapshot keys on the
// claude session id (`reducePeerStatuses` picks the newest pid file per session),
// so it joins against the broker→claude mapping identically for both backends.
//
// The stateful snapshot logic (`ingest`/`drop`) is separated from the fs watcher so it
// is unit-tested without fs timing; the parser and reducer are pure and tested
// on their own.

import { EventEmitter } from 'node:events';
import { mkdirSync, promises as fsp } from 'node:fs';
import { extname, sep as pathSep } from 'node:path';
import { TieredPoller } from './tieredPoller.js';
import { NATIVE_RECURSIVE_DEFAULT, RecursiveDirWatcher, type DirWatcher, recordScanSpans } from './recursiveDirWatcher.js';
import { parsePeerStatus, type PeerStatus } from './peerStatus.js';
import { reducePeerStatuses } from './peerStatusReconcile.js';

export interface PeerStatusWatcher {
  on(event: 'change', listener: (snapshot: PeerStatus[]) => void): this;
  off(event: 'change', listener: (snapshot: PeerStatus[]) => void): this;
  emit(event: 'change', snapshot: PeerStatus[]): boolean;
}

/** Stable key of a reduced snapshot so we only emit on a genuine change. */
function snapshotKey(reduced: Map<string, PeerStatus>): string {
  return [...reduced.values()]
    .map((s) => `${s.sessionId}:${s.status}:${s.waitingFor ?? ''}`)
    .sort()
    .join('|');
}

export class PeerStatusWatcher extends EventEmitter {
  private watcher: DirWatcher | null = null;
  private pollWatcher: TieredPoller | null = null;
  private pollWatcherPromise: Promise<TieredPoller | null> | null = null;
  private readonly watchedDirs = new Set<string>();
  private readonly polledDirs = new Set<string>();
  // path → last successfully-parsed status. A parse failure (mid-write) leaves
  // the prior entry intact rather than churning to nothing.
  private readonly byPath = new Map<string, PeerStatus>();
  private lastKey = '';
  private readonly nativeRecursive: boolean;
  // path → id of its newest read. Raw fs.watch fires several events per write
  // and reads can finish out of order; only the newest-started read may apply.
  private readonly readSeq = new Map<string, number>();

  constructor(opts: { nativeRecursive?: boolean } = {}) {
    super();
    this.nativeRecursive = opts.nativeRecursive ?? NATIVE_RECURSIVE_DEFAULT;
  }

  async start(): Promise<void> {
    if (this.watcher) return;
    // depth 0: <pid>.json sit directly in sessions/, which keeps every stale one.
    this.watcher = this.nativeRecursive
      ? new RecursiveDirWatcher({ depth: 0, filter: (p) => extname(p) === '.json', onScan: recordScanSpans('peer') })
      : (await import('chokidar')).watch([], { depth: 0, ignoreInitial: false, persistent: true });
    this.wireHandlers(this.watcher);
  }

  async stop(): Promise<void> {
    if (!this.watcher) return;
    await this.watcher.close();
    this.watcher = null;
    const poller = await this.pollWatcherPromise;
    await poller?.close();
    this.pollWatcher = null;
    this.pollWatcherPromise = null;
    this.polledDirs.clear();
    this.watchedDirs.clear();
    this.byPath.clear();
    this.readSeq.clear();
    this.lastKey = '';
  }

  /** Watch a host-visible sessions dir via inotify. No-op until start(). */
  registerDir(dir: string): void {
    if (!this.watcher) return;
    if (this.watchedDirs.has(dir)) return;
    this.watchedDirs.add(dir);
    try { mkdirSync(dir, { recursive: true }); } catch { /* add() surfaces fs errors via 'error' */ }
    this.watcher.add(dir);
  }

  /** Watch a dir that needs POLLING (no inotify — a \\wsl.localhost share). */
  registerPolledDir(dir: string): void {
    if (!this.watcher) return;
    if (this.watchedDirs.has(dir)) return;
    this.watchedDirs.add(dir);
    this.polledDirs.add(dir);
    try { mkdirSync(dir, { recursive: true }); } catch { /* see registerDir */ }
    void this.ensurePollWatcher().then((w) => {
      if (w && this.polledDirs.has(dir)) w.add(dir);
    });
  }

  unregisterDir(dir: string): void {
    if (!this.watcher) return;
    if (!this.watchedDirs.delete(dir)) return;
    if (this.polledDirs.delete(dir)) {
      void this.pollWatcherPromise?.then((w) => w?.unwatch(dir));
    } else {
      this.watcher.unwatch(dir);
    }
    const prefix = dir + pathSep;
    let changed = false;
    for (const path of [...this.byPath.keys()]) {
      if (path === dir || path.startsWith(prefix)) {
        this.byPath.delete(path);
        changed = true;
      }
    }
    if (changed) this.emitIfChanged();
  }

  // Two-speed: status files written in the last day are re-stat()ed every
  // 1.5 s, the dir is re-listed every 30 s (it keeps every stale pid file, so
  // chokidar usePolling held ~250 watchers on one WSL workspace, 2026-12-31).
  private ensurePollWatcher(): Promise<TieredPoller | null> {
    if (!this.pollWatcherPromise) {
      if (!this.watcher) return Promise.resolve(null);
      this.pollWatcher = new TieredPoller({ depth: 0, ext: '.json' });
      this.wireHandlers(this.pollWatcher);
      this.pollWatcherPromise = Promise.resolve(this.pollWatcher);
    }
    return this.pollWatcherPromise;
  }

  private wireHandlers(w: DirWatcher): void {
    const onTouch = (p: string): void => { void this.onTouch(p); };
    w.on('add', onTouch)
      .on('change', onTouch)
      .on('unlink', (p) => { this.readSeq.delete(p); if (this.drop(p)) this.emitIfChanged(); })
      .on('error', (err) => console.error('[peerStatusWatcher] error:', err));
  }

  private async onTouch(path: string): Promise<void> {
    if (extname(path) !== '.json') return;
    const seq = (this.readSeq.get(path) ?? 0) + 1;
    this.readSeq.set(path, seq);
    let raw: string;
    try {
      raw = await fsp.readFile(path, 'utf8');
    } catch {
      return; // vanished between event and read — the unlink handler covers it
    }
    if (this.readSeq.get(path) !== seq) return;
    if (this.ingest(path, raw)) this.emitIfChanged();
  }

  // ── stateful core (unit-tested without chokidar) ──────────────────────────

  /** Parse `raw` for `path`; update state. Returns whether byPath changed. */
  ingest(path: string, raw: string): boolean {
    const parsed = parsePeerStatus(raw);
    if (!parsed) return false; // partial/foreign file — keep any prior entry
    const prev = this.byPath.get(path);
    if (prev && prev.sessionId === parsed.sessionId && prev.status === parsed.status &&
        prev.waitingFor === parsed.waitingFor) {
      return false;
    }
    this.byPath.set(path, parsed);
    return true;
  }

  /** Forget `path` (file removed). Returns whether byPath changed. */
  drop(path: string): boolean {
    return this.byPath.delete(path);
  }

  /** Authoritative per-session snapshot (newest pid file per session). */
  snapshot(): PeerStatus[] {
    return [...reducePeerStatuses(this.byPath.values()).values()];
  }

  /** Emit 'change' only when the reduced snapshot differs from the last emit. */
  emitIfChanged(): void {
    const reduced = reducePeerStatuses(this.byPath.values());
    const key = snapshotKey(reduced);
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.emit('change', [...reduced.values()]);
  }
}
