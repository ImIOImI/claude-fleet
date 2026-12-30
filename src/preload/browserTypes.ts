// In-app browser (D229–D231): payloads shared by main, preload and renderer.

export interface BrowserTabState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Last load failure for the current URL, cleared on the next navigation. */
  error?: string;
}

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A page asked for a new window, or a preview targets a tab: open (or focus) a browser tab in this workspace. */
export interface BrowserOpenRequest {
  workspaceId: string;
  url: string;
}

export const BROWSER_TAB_ID_RE = /^browser-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Only http(s) pages load in a browser tab. */
export function isBrowsableUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Address-bar input → a URL to load, or null. A bare `host[:port][/path]`
 * gets `http://` (workspace services are plain http); `about:blank` is allowed.
 */
export function normalizeAddress(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  if (s === 'about:blank') return s;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return isBrowsableUrl(s) ? new URL(s).toString() : null;
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(s)) return null;
  const withScheme = `http://${s}`;
  return isBrowsableUrl(withScheme) ? new URL(withScheme).toString() : null;
}

/**
 * Image tabs (terminal `[image]` links): main's per-workspace browser proxy
 * answers this reserved host itself from files read out of the workspace; it
 * is never dialed. `.invalid` never resolves anywhere else.
 */
export const IMAGE_HOST = 'fleet-image.invalid';

/** `http://fleet-image.invalid/<token>/<name>` → `<name>`, else null. */
export function imageTabName(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' || u.hostname !== IMAGE_HOST || u.port) return null;
    const m = /^\/[0-9a-f]{32}\/([^/]+)$/.exec(u.pathname);
    return m ? decodeURIComponent(m[1]!) : null;
  } catch {
    return null;
  }
}

/** Tab label: host[:port] + path, without the scheme or a lone `/`; an image tab's file name. */
export function browserTabLabel(url: string): string {
  const image = imageTabName(url);
  if (image) return image;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return url;
    const path = u.pathname === '/' ? '' : u.pathname;
    return `${u.host}${path}`;
  } catch {
    return url || 'new tab';
  }
}

/** Same scheme, host and port. */
export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}
