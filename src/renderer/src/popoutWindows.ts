import { windowOfTabs, type WindowsState } from '../../preload/windowTypes';

/** Placement for the first render; without it every tab stays in the main window rather than none mounting. */
export function initialWindowsState(): WindowsState {
  try {
    return window.api.windows.initial();
  } catch {
    return { mainWindowId: null, selfWindowId: null, windows: [] };
  }
}

/** Ctrl+Shift+N opens the active tab in a new window (D234). */
export function isPopOutShortcut(e: Pick<KeyboardEvent, 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey' | 'code'>): boolean {
  return e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.code === 'KeyN';
}

/** A tab drag that no strip accepted: main decides where it lands. */
export function tabDroppedOutside(e: { dataTransfer: Pick<DataTransfer, 'dropEffect'> | null }): boolean {
  return e.dataTransfer?.dropEffect === 'none';
}

/**
 * Whether a tab shows in this pane. `state` undefined: placement unaware
 * (every tab is here); null: not known yet (nothing is).
 */
export function tabIsHere(tabId: string, state: WindowsState | null | undefined, popout: boolean, placed = windowOfTabs(state ?? null)): boolean {
  if (state === undefined) return !popout;
  if (state === null) return false;
  return popout ? placed.get(tabId) === state.selfWindowId : !placed.has(tabId);
}

/** Popped-out tab count per workspace, for the main window's chip. */
export function poppedOutCounts(state: WindowsState | null): Map<string, number> {
  const out = new Map<string, number>();
  for (const w of state?.windows ?? []) out.set(w.workspaceId, (out.get(w.workspaceId) ?? 0) + w.tabs.length);
  return out;
}

/** Chip sub-line suffix: "N in a window". */
export function inWindowLabel(n: number): string | null {
  return n > 0 ? `${n} in a window` : null;
}

/** The pop-out window's title: workspace name and tab count. */
export function popoutTitle(name: string, tabs: number): string {
  return `${name} · ${tabs} ${tabs === 1 ? 'tab' : 'tabs'}`;
}
