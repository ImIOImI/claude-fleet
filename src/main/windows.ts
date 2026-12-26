// Pop-out windows (D234, D235): main owns which window shows each tab.
// A tab absent from the placement is in the main window. Terminal output
// already follows placement: each window's renderer attaches its own PTY
// handles, and `pty:data` goes to the attaching window only.

import { BrowserWindow, ipcMain, screen, type IpcMainInvokeEvent } from 'electron';
import type { PersistedWindow, ScreenPoint, TabRef, WindowRect, WindowsState } from '../preload/windowTypes.js';
import {
  Placement,
  clampToDisplays,
  isScreenPoint,
  isTabRef,
  newWindowBounds,
  resolveDrop,
  stripToScreen,
  type DropTarget
} from './windowsModel.js';

export interface WindowsDeps {
  createWindow(workspaceId: string, bounds: WindowRect): BrowserWindow;
  readPersisted(): PersistedWindow[];
  writePersisted(windows: PersistedWindow[]): Promise<void>;
  /** Tab ids in the workspace's sessions.json; null when the workspace no longer exists. */
  inventoryTabs(workspaceId: string): Promise<Set<string> | null>;
  /** Re-parent a browser tab's view; no-op for unknown tabs. */
  moveBrowserTab(tabId: string, win: BrowserWindow): void;
  logError(message: string): void;
}

const PERSIST_DEBOUNCE_MS = 400;
/** A just-placed tab may not be in sessions.json yet; prune only placements older than this. */
const PRUNE_GRACE_MS = 5_000;

export class WindowManager {
  private deps: WindowsDeps | null = null;
  private readonly placement = new Placement();
  private main: BrowserWindow | null = null;
  private readonly wins = new Map<number, BrowserWindow>();
  private readonly strips = new Map<number, WindowRect | null>();
  private readonly placedAt = new Map<string, number>();
  /** Closing these drops their tabs' placement without returning them (workspace deleted). */
  private readonly discarding = new Set<number>();
  private quitting = false;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private restored: Promise<void> = Promise.resolve();
  /** Persisted windows awaiting restore, as placeholder window ids (negative), so their tabs never mount in main first. */
  private readonly pending = new Map<number, PersistedWindow>();
  private lastWritten: string | null = null;

  configure(deps: WindowsDeps): void {
    this.deps = deps;
  }

  setMain(win: BrowserWindow): void {
    this.main = win;
    this.quitting = false;
    this.seedPending();
    win.on('closed', () => {
      if (this.main !== win) return;
      this.main = null;
      // Popouts can't outlive the main window; keep them persisted for next start.
      this.markQuitting();
      for (const w of [...this.wins.values()]) if (!w.isDestroyed()) w.close();
    });
  }

  /** `getAllWindows()` order is not creation order, so callers wanting the main window ask here. */
  mainWindow(): BrowserWindow | null {
    return this.main && !this.main.isDestroyed() ? this.main : null;
  }

  markQuitting(): void {
    if (this.quitting) return;
    this.flushPersist();
    this.quitting = true;
  }

  /** Placeholders for persisted windows: renderers see their tabs as away from the first `windows:initial`. */
  private seedPending(): void {
    if (this.pending.size > 0 || this.placement.snapshot().length > 0 || !this.deps) return;
    let next = -1;
    const saved = this.deps.readPersisted();
    this.lastWritten = JSON.stringify(saved);
    for (const s of saved) {
      const id = next--;
      this.pending.set(id, s);
      this.placement.addWindow(id, s.workspaceId);
      for (const t of s.tabs) if (this.placement.windowOf(t.tabId) === null) this.placement.place(t.tabId, id);
    }
  }

  /** Reopen persisted windows in place of their placeholders; tabs no longer listed go back to main. */
  restore(): Promise<void> {
    this.restored = this.doRestore().catch((e) => {
      this.deps?.logError(`restore windows: ${String(e)}`);
      for (const id of [...this.pending.keys()]) this.placement.removeWindow(id);
      this.pending.clear();
      this.changed();
    });
    return this.restored;
  }

  private async doRestore(): Promise<void> {
    if (this.pending.size === 0) return;
    const deps = this.need();
    const areas = screen.getAllDisplays().map((d) => d.workArea);
    for (const [placeholder, s] of [...this.pending]) {
      const tabs = this.placement.removeWindow(placeholder);
      this.pending.delete(placeholder);
      const live = await deps.inventoryTabs(s.workspaceId);
      const keep = live ? tabs.filter((t) => live.has(t)) : [];
      if (keep.length === 0) continue;
      const id = this.open(s.workspaceId, clampToDisplays(s.bounds, areas));
      for (const t of keep) this.place(t, id);
    }
    this.changed();
  }

  state(selfWindowId: number | null): WindowsState {
    return { mainWindowId: this.main && !this.main.isDestroyed() ? this.main.id : null, selfWindowId, windows: this.placement.snapshot() };
  }

  async list(sender: BrowserWindow | null): Promise<WindowsState> {
    await this.restored;
    return this.state(sender?.id ?? null);
  }

  windowOf(tabId: string): number | null {
    return this.placement.windowOf(tabId);
  }

  reportStrip(win: BrowserWindow | null, rect: WindowRect | null): void {
    if (win) this.strips.set(win.id, rect);
  }

  /** Menu / shortcut (no `at`): a new window. Drag release (`at`): hit-test every window. */
  popOut(ref: TabRef, at: ScreenPoint | undefined, sender: BrowserWindow | null): void {
    const from = this.placement.windowOf(ref.tabId);
    this.assertRef(ref, from);
    if (!at) {
      const src = from !== null ? this.wins.get(from) : this.main;
      this.toNewWindow(ref, newWindowBounds(null, src && !src.isDestroyed() ? src.getBounds() : sender?.getBounds() ?? null));
      return;
    }
    const point = this.cursor() ?? at;
    const result = resolveDrop(ref.workspaceId, from, point, this.targets());
    if (result.kind === 'none') return;
    if (result.kind === 'move') {
      this.moveTo(ref, result.windowId);
      return;
    }
    const bounds = clampToDisplays(newWindowBounds(point, null), screen.getAllDisplays().map((d) => d.workArea));
    // The window's only tab: move the window instead of replacing it.
    if (from !== null && this.placement.tabsOf(from).length === 1) {
      this.wins.get(from)?.setPosition(bounds.x, bounds.y);
      return;
    }
    this.toNewWindow(ref, bounds);
  }

  returnTab(ref: TabRef): void {
    this.assertRef(ref, this.placement.windowOf(ref.tabId));
    this.moveTo(ref, null);
  }

  /** `windowId` is the main window's id or a popout of the same workspace. */
  moveTab(ref: TabRef, windowId: number): void {
    this.assertRef(ref, this.placement.windowOf(ref.tabId));
    if (this.main && windowId === this.main.id) return this.moveTo(ref, null);
    if (this.placement.workspaceOf(windowId) !== ref.workspaceId) throw new Error('window belongs to another workspace');
    this.moveTo(ref, windowId);
  }

  focus(windowId: number): void {
    if (this.pending.has(windowId)) return;
    const win = this.main && this.main.id === windowId ? this.main : this.wins.get(windowId);
    if (!win || win.isDestroyed()) throw new Error('no such window');
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  /**
   * sessions.json changed: drop placements of tabs it no longer lists. A
   * window's own write is authoritative for its tabs; another window's may
   * predate a just-placed tab, so those get a grace period.
   */
  pruneTabs(workspaceId: string, tabIds: Set<string>, writer: number | null): void {
    const now = Date.now();
    let touched = false;
    for (const id of this.placement.windowsFor(workspaceId)) {
      for (const t of this.placement.tabsOf(id)) {
        if (tabIds.has(t) || (id !== writer && now - (this.placedAt.get(t) ?? 0) < PRUNE_GRACE_MS)) continue;
        this.place(t, null);
        touched = true;
      }
      this.closeIfEmpty(id);
    }
    if (touched) this.changed();
  }

  /** Workspace deleted: close its windows; nothing returns to main. */
  forgetWorkspace(workspaceId: string): void {
    for (const id of this.placement.windowsFor(workspaceId)) {
      this.discarding.add(id);
      const win = this.wins.get(id);
      if (win && !win.isDestroyed()) win.close();
      else this.dropWindow(id);
    }
  }

  private need(): WindowsDeps {
    if (!this.deps) throw new Error('windows not configured');
    return this.deps;
  }

  private assertRef(ref: TabRef, from: number | null): void {
    if (from !== null && this.placement.workspaceOf(from) !== ref.workspaceId) throw new Error('tab belongs to another workspace');
  }

  private cursor(): ScreenPoint | null {
    try {
      return screen.getCursorScreenPoint();
    } catch {
      return null;
    }
  }

  private targets(): DropTarget[] {
    const out: DropTarget[] = [];
    const add = (win: BrowserWindow, windowId: number | null, workspaceId: string | null): void => {
      if (win.isDestroyed() || !win.isVisible() || win.isMinimized()) return;
      const strip = this.strips.get(win.id);
      const zoom = win.webContents.getZoomFactor();
      out.push({ windowId, workspaceId, bounds: win.getBounds(), strip: strip ? stripToScreen(win.getContentBounds(), strip, zoom) : null });
    };
    if (this.main) add(this.main, null, null);
    for (const [id, win] of this.wins) add(win, id, this.placement.workspaceOf(id));
    return out;
  }

  private open(workspaceId: string, bounds: WindowRect): number {
    const win = this.need().createWindow(workspaceId, bounds);
    const id = win.id;
    this.wins.set(id, win);
    this.placement.addWindow(id, workspaceId);
    const persist = (): void => this.schedulePersist();
    win.on('move', persist);
    win.on('resize', persist);
    win.on('close', () => this.onClose(id));
    win.on('closed', () => {
      this.wins.delete(id);
      this.strips.delete(id);
      if (this.placement.hasWindow(id)) this.dropWindow(id);
    });
    return id;
  }

  private onClose(id: number): void {
    if (this.quitting) return;
    this.dropWindow(id);
  }

  private dropWindow(id: number): void {
    const discard = this.discarding.delete(id);
    const main = this.main;
    const tabs = this.placement.removeWindow(id);
    for (const t of tabs) {
      this.placedAt.delete(t);
      if (!discard && main && !main.isDestroyed()) this.need().moveBrowserTab(t, main);
    }
    this.changed();
  }

  private place(tabId: string, windowId: number | null): void {
    this.placement.place(tabId, windowId);
    if (windowId === null) this.placedAt.delete(tabId);
    else this.placedAt.set(tabId, Date.now());
  }

  private toNewWindow(ref: TabRef, bounds: WindowRect): void {
    const from = this.placement.windowOf(ref.tabId);
    const id = this.open(ref.workspaceId, bounds);
    this.place(ref.tabId, id);
    this.need().moveBrowserTab(ref.tabId, this.wins.get(id)!);
    this.closeIfEmpty(from);
    this.changed();
  }

  private moveTo(ref: TabRef, windowId: number | null): void {
    const from = this.placement.windowOf(ref.tabId);
    if (from === windowId) return;
    const target = windowId === null ? this.main : this.wins.get(windowId);
    if (!target || target.isDestroyed()) throw new Error('no such window');
    this.place(ref.tabId, windowId);
    this.need().moveBrowserTab(ref.tabId, target);
    this.closeIfEmpty(from);
    this.changed();
    target.focus();
  }

  private closeIfEmpty(windowId: number | null): void {
    if (windowId === null || this.placement.tabsOf(windowId).length > 0) return;
    this.placement.removeWindow(windowId);
    const win = this.wins.get(windowId);
    if (win && !win.isDestroyed()) win.close();
  }

  private changed(): void {
    for (const win of [this.main, ...this.wins.values()]) {
      if (!win || win.isDestroyed()) continue;
      try {
        win.webContents.send('windows:changed', this.state(win.id));
      } catch {
        /* mid-teardown */
      }
    }
    this.schedulePersist();
  }

  private schedulePersist(): void {
    if (this.quitting) return;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => this.flushPersist(), PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }

  private flushPersist(): void {
    if (this.quitting || !this.deps || this.pending.size > 0) return;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    const out: PersistedWindow[] = [];
    for (const w of this.placement.snapshot()) {
      const win = this.wins.get(w.windowId);
      if (!win || win.isDestroyed() || w.tabs.length === 0) continue;
      out.push({ workspaceId: w.workspaceId, bounds: win.getNormalBounds(), tabs: w.tabs.map((tabId) => ({ workspaceId: w.workspaceId, tabId })) });
    }
    const key = JSON.stringify(out);
    if (key === this.lastWritten) return;
    this.lastWritten = key;
    void this.deps.writePersisted(out).catch((e) => this.deps?.logError(`persist windows: ${String(e)}`));
  }
}

export const windowManager = new WindowManager();

export function registerWindowsIpc(m: WindowManager): void {
  const sender = (e: IpcMainInvokeEvent): BrowserWindow | null => BrowserWindow.fromWebContents(e.sender);
  const ref = (v: unknown): TabRef => {
    if (!isTabRef(v)) throw new Error('bad tab ref');
    return { workspaceId: v.workspaceId, tabId: v.tabId };
  };
  ipcMain.handle('windows:popOut', (e, tab: unknown, at?: unknown) => m.popOut(ref(tab), isScreenPoint(at) ? at : undefined, sender(e)));
  ipcMain.handle('windows:returnTab', (_e, tab: unknown) => m.returnTab(ref(tab)));
  ipcMain.handle('windows:moveTab', (_e, tab: unknown, windowId: unknown) => {
    if (typeof windowId !== 'number' || !Number.isInteger(windowId)) throw new Error('bad window id');
    m.moveTab(ref(tab), windowId);
  });
  ipcMain.handle('windows:focus', (_e, windowId: unknown) => {
    if (typeof windowId !== 'number' || !Number.isInteger(windowId)) throw new Error('bad window id');
    m.focus(windowId);
  });
  ipcMain.handle('windows:list', (e) => m.list(sender(e)));
  // Synchronous so a renderer's first render already knows which tabs are elsewhere.
  ipcMain.on('windows:initial', (e) => {
    e.returnValue = m.state(BrowserWindow.fromWebContents(e.sender)?.id ?? null);
  });
  ipcMain.on('windows:reportStrip', (e, rect: unknown) => {
    const r = rect && typeof rect === 'object' ? (rect as Record<string, unknown>) : null;
    const ok = r && ['x', 'y', 'width', 'height'].every((k) => typeof r[k] === 'number' && Number.isFinite(r[k]));
    m.reportStrip(BrowserWindow.fromWebContents(e.sender), ok ? (r as unknown as WindowRect) : null);
  });
}
