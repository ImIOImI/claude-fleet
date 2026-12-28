// Pop-out windows (D234, D235): payloads shared by main, preload and renderer.

export interface TabRef {
  workspaceId: string;
  tabId: string;
}

export interface ScreenPoint {
  x: number;
  y: number;
}

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PopoutWindowInfo {
  windowId: number;
  workspaceId: string;
  /** Tab ids placed in this window, in placement order. */
  tabs: string[];
}

/** Every window's placement, as seen by the window that receives it. */
export interface WindowsState {
  mainWindowId: number | null;
  /** The receiving window's id. */
  selfWindowId: number | null;
  windows: PopoutWindowInfo[];
}

/** `config.json` `uiPrefs.windows` entry. */
export interface PersistedWindow {
  workspaceId: string;
  bounds: WindowRect;
  tabs: TabRef[];
}

const WORKSPACE_ID_RE = /^[0-9A-Za-z_-]{1,64}$/;

/** The workspace a `?popout=<id>` renderer shows, or null for the main window. */
export function popoutWorkspaceFromSearch(search: string): string | null {
  const id = new URLSearchParams(search).get('popout');
  return id && WORKSPACE_ID_RE.test(id) ? id : null;
}

export function isWorkspaceId(v: unknown): v is string {
  return typeof v === 'string' && WORKSPACE_ID_RE.test(v);
}

/** Popped-out tab id → window id. Tabs absent from the map are in the main window. */
export function windowOfTabs(state: WindowsState | null): Map<string, number> {
  const out = new Map<string, number>();
  for (const w of state?.windows ?? []) for (const t of w.tabs) out.set(t, w.windowId);
  return out;
}
