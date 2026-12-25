import { sameOrigin } from '../../preload/browserTypes';
import type { BrowserBounds } from '../../preload/browserTypes';

/** Ctrl+Shift+B opens a browser tab (D233). */
export function isNewBrowserShortcut(e: Pick<KeyboardEvent, 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey' | 'code'>): boolean {
  return e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.code === 'KeyB';
}

export function newBrowserTabId(): string {
  return `browser-${globalThis.crypto.randomUUID()}`;
}

/** The browser tab a preview should focus: same origin as `url`, else none. */
export function tabForUrl<T extends { id: string; kind?: string; url?: string }>(tabs: T[], url: string): T | undefined {
  return tabs.find((t) => t.kind === 'browser' && !!t.url && sameOrigin(t.url, url));
}

interface Rect { left: number; top: number; right: number; bottom: number }

function intersects(a: Rect, b: Rect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/**
 * The native view paints above every DOM element, so it is hidden while a
 * menu or dialog overlaps it, and shortened to end above a toast stack.
 * Returns the rect to report, or null to hide.
 */
export function viewBounds(placeholder: Rect, overlays: Rect[], toasts: Rect[]): BrowserBounds | null {
  if (placeholder.right - placeholder.left < 1 || placeholder.bottom - placeholder.top < 1) return null;
  if (overlays.some((o) => intersects(o, placeholder))) return null;
  let bottom = placeholder.bottom;
  for (const t of toasts) {
    if (intersects(t, { ...placeholder, bottom })) bottom = Math.min(bottom, t.top - 8);
  }
  if (bottom - placeholder.top < 40) return null;
  return { x: placeholder.left, y: placeholder.top, width: placeholder.right - placeholder.left, height: bottom - placeholder.top };
}

/** `http://localhost:<port>/…` or 127.0.0.1 → the container port, for "Open externally". */
export function containerPortOf(url: string): number | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' || (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1')) return null;
    const p = Number(u.port || '80');
    return Number.isInteger(p) && p > 0 && p < 65536 ? p : null;
  } catch {
    return null;
  }
}
