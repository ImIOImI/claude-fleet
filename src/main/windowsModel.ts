// Pure placement and geometry for pop-out windows (D234, D235); windows.ts drives Electron with it.

import { isWorkspaceId, type PersistedWindow, type PopoutWindowInfo, type ScreenPoint, type TabRef, type WindowRect } from '../preload/windowTypes.js';

export const POPOUT_DEFAULT_SIZE = { width: 960, height: 640 };
const MIN_SIZE = { width: 420, height: 300 };
const MAX_PERSISTED_WINDOWS = 32;
const MAX_TABS_PER_WINDOW = 200;
const TAB_ID_RE = /^[\w.-]{1,200}$/;

export class Placement {
  private readonly windows = new Map<number, { workspaceId: string; tabs: string[] }>();
  private readonly tabWindow = new Map<string, number>();

  addWindow(windowId: number, workspaceId: string): void {
    if (!this.windows.has(windowId)) this.windows.set(windowId, { workspaceId, tabs: [] });
  }

  hasWindow(windowId: number): boolean {
    return this.windows.has(windowId);
  }

  workspaceOf(windowId: number): string | null {
    return this.windows.get(windowId)?.workspaceId ?? null;
  }

  /** Drops the window; its tabs fall back to the main window. Returns them. */
  removeWindow(windowId: number): string[] {
    const w = this.windows.get(windowId);
    if (!w) return [];
    this.windows.delete(windowId);
    for (const t of w.tabs) this.tabWindow.delete(t);
    return w.tabs;
  }

  /** `windowId` null places the tab in the main window. */
  place(tabId: string, windowId: number | null): void {
    const prev = this.tabWindow.get(tabId);
    if (prev === windowId) return;
    if (prev !== undefined) {
      const w = this.windows.get(prev);
      if (w) w.tabs = w.tabs.filter((t) => t !== tabId);
      this.tabWindow.delete(tabId);
    }
    if (windowId === null) return;
    const w = this.windows.get(windowId);
    if (!w) throw new Error('no such window');
    w.tabs.push(tabId);
    this.tabWindow.set(tabId, windowId);
  }

  windowOf(tabId: string): number | null {
    return this.tabWindow.get(tabId) ?? null;
  }

  tabsOf(windowId: number): string[] {
    return [...(this.windows.get(windowId)?.tabs ?? [])];
  }

  windowsFor(workspaceId: string): number[] {
    return [...this.windows].filter(([, w]) => w.workspaceId === workspaceId).map(([id]) => id);
  }

  snapshot(): PopoutWindowInfo[] {
    return [...this.windows].map(([windowId, w]) => ({ windowId, workspaceId: w.workspaceId, tabs: [...w.tabs] }));
  }
}

export function contains(r: WindowRect, p: ScreenPoint): boolean {
  return p.x >= r.x && p.y >= r.y && p.x < r.x + r.width && p.y < r.y + r.height;
}

/** A window a dragged tab can land on. `windowId` null is the main window. */
export interface DropTarget {
  windowId: number | null;
  workspaceId: string | null;
  bounds: WindowRect;
  strip: WindowRect | null;
}

export type DropResult = { kind: 'none' } | { kind: 'move'; windowId: number | null } | { kind: 'new' };

/**
 * Where a tab dragged out of window `from` lands. Strips win over window
 * bodies; the source window is checked first because it is focused (on top)
 * for the whole drag.
 */
export function resolveDrop(workspaceId: string, from: number | null, point: ScreenPoint, targets: DropTarget[]): DropResult {
  const ordered = [...targets.filter((t) => t.windowId === from), ...targets.filter((t) => t.windowId !== from)];
  const accept = (t: DropTarget): DropResult => {
    if (t.windowId === from) return { kind: 'none' };
    if (t.windowId === null) return { kind: 'move', windowId: null };
    return t.workspaceId === workspaceId ? { kind: 'move', windowId: t.windowId } : { kind: 'new' };
  };
  const strip = ordered.find((t) => t.strip && contains(t.strip, point));
  if (strip) return accept(strip);
  const body = ordered.find((t) => contains(t.bounds, point));
  if (!body) return { kind: 'new' };
  // Releasing over the main window's own body is the "drag it out of the strip" gesture.
  if (body.windowId === from) return from === null ? { kind: 'new' } : { kind: 'none' };
  return accept(body);
}

/** Strip rect reported in renderer CSS px → screen DIP. */
export function stripToScreen(content: WindowRect, strip: WindowRect, zoom: number): WindowRect {
  return {
    x: content.x + strip.x * zoom,
    y: content.y + strip.y * zoom,
    width: strip.width * zoom,
    height: strip.height * zoom
  };
}

/** A new window's bounds: centred on the tab under the cursor, or cascaded from the source window. */
export function newWindowBounds(at: ScreenPoint | null, source: WindowRect | null): WindowRect {
  const { width, height } = POPOUT_DEFAULT_SIZE;
  if (at) return { x: Math.round(at.x - 80), y: Math.round(at.y - 16), width, height };
  if (source) return { x: source.x + 48, y: source.y + 48, width, height };
  return { x: 80, y: 80, width, height };
}

/** Fit bounds onto the display they overlap most (or the first), shrinking to the work area if needed. */
export function clampToDisplays(b: WindowRect, workAreas: WindowRect[]): WindowRect {
  if (workAreas.length === 0) return b;
  const overlap = (a: WindowRect): number =>
    Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  let area = workAreas[0];
  for (const a of workAreas) if (overlap(a) > overlap(area)) area = a;
  const width = Math.min(Math.max(b.width, MIN_SIZE.width), area.width);
  const height = Math.min(Math.max(b.height, MIN_SIZE.height), area.height);
  const x = Math.min(Math.max(b.x, area.x), area.x + area.width - width);
  const y = Math.min(Math.max(b.y, area.y), area.y + area.height - height);
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

function rect(v: unknown): WindowRect | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const n = (k: string): number | null => (typeof o[k] === 'number' && Number.isFinite(o[k]) ? (o[k] as number) : null);
  const [x, y, width, height] = [n('x'), n('y'), n('width'), n('height')];
  if (x === null || y === null || width === null || height === null || width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

export function isTabRef(v: unknown): v is TabRef {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return isWorkspaceId(o.workspaceId) && typeof o.tabId === 'string' && TAB_ID_RE.test(o.tabId);
}

export function isScreenPoint(v: unknown): v is ScreenPoint {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return typeof o.x === 'number' && Number.isFinite(o.x) && typeof o.y === 'number' && Number.isFinite(o.y);
}

/** Untrusted `uiPrefs.windows` → entries with a valid workspace, bounds and at least one tab of that workspace. */
export function parsePersistedWindows(v: unknown): PersistedWindow[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: PersistedWindow[] = [];
  for (const raw of v.slice(0, MAX_PERSISTED_WINDOWS)) {
    if (!raw || typeof raw !== 'object') continue;
    const o = raw as Record<string, unknown>;
    const bounds = rect(o.bounds);
    if (!isWorkspaceId(o.workspaceId) || !bounds || !Array.isArray(o.tabs)) continue;
    const workspaceId = o.workspaceId;
    const tabs = o.tabs.filter((t): t is TabRef => isTabRef(t) && t.workspaceId === workspaceId).slice(0, MAX_TABS_PER_WINDOW);
    if (tabs.length > 0) out.push({ workspaceId, bounds, tabs: tabs.map((t) => ({ workspaceId, tabId: t.tabId })) });
  }
  return out;
}
