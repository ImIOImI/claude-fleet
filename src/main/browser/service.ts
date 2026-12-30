// In-app browser tabs (D229): one sandboxed WebContentsView per tab, laid over
// the renderer's placeholder, in a per-workspace partition whose only route
// out is that workspace's authenticated loopback proxy (D230), which dials
// directly or through the network gateway (D259).

import { app, session as electronSession, WebContentsView, type BrowserWindow, type Session, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { BrowserProxy, type ParentProxy } from './proxy.js';
import { destinationOf } from './upstream.js';
import { BROWSER_TAB_ID_RE, IMAGE_HOST, isBrowsableUrl, type BrowserBounds, type BrowserTabState } from '../../preload/browserTypes.js';

export interface BrowserServiceDeps {
  dial(workspaceId: string, host: string, port: number): Promise<Duplex>;
  /** A parent proxy (the network gateway) for `host:port`, or null to `dial` it. */
  parent?(workspaceId: string, host: string, port: number): Promise<ParentProxy | null>;
  /** Throws a user-facing message when this workspace can't host a browser opening `url`. */
  assertSupported(workspaceId: string, url: string): Promise<void>;
  /** Answers IMAGE_HOST requests (image tabs); the proxy never dials that host. */
  images?: { respond(workspaceId: string, method: string, path: string): Promise<Buffer> };
  logError(message: string, workspaceId?: string): void;
}

interface Tab {
  id: string;
  workspaceId: string;
  win: BrowserWindow;
  view: WebContentsView;
  wcId: number;
  error?: string;
}

interface WorkspaceEntry {
  proxy: BrowserProxy;
  port: number;
  session: Session;
  /** `host:port` → the gateway's latest refusal, for the tab's error state. */
  refusals: Map<string, { message: string; at: number }>;
}

const REFUSAL_TTL_MS = 15_000;
const MAX_REFUSALS = 64;

const settled = new WeakMap<Promise<WorkspaceEntry>, WorkspaceEntry>();
const WORKSPACE_ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
const ALLOWED_REQUEST_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:', 'data:', 'blob:']);

export function partitionFor(workspaceId: string): string {
  return `persist:ws-${workspaceId}`;
}

export class BrowserService {
  private readonly tabs = new Map<string, Tab>();
  private readonly workspaces = new Map<string, Promise<WorkspaceEntry>>();
  /** webContents id → workspace, for every live tab view. */
  private readonly viewOwners = new Map<number, string>();
  /** Opens still awaiting setup, by tab id; a close meanwhile is recorded and applied when the open lands. */
  private readonly pending = new Map<string, { opening: Promise<{ tabId: string }>; closed: boolean }>();

  constructor(private readonly deps: BrowserServiceDeps) {
    app.on('login', (event, webContents, _details, authInfo, callback) => {
      if (!authInfo.isProxy || authInfo.host !== '127.0.0.1') return;
      this.answerLogin(event, webContents, authInfo.port, callback);
    });
  }

  // preventDefault must run synchronously; a workspace's entry has settled before any of its views loads.
  private answerLogin(event: Electron.Event, wc: WebContents | null, port: number, callback: (u?: string, p?: string) => void): void {
    // Only that workspace's own tab views get the credentials.
    const workspaceId = wc ? this.viewOwners.get(wc.id) : undefined;
    if (!workspaceId) return;
    const entryP = this.workspaces.get(workspaceId);
    const entry = entryP ? settled.get(entryP) : undefined;
    if (!entry || entry.port !== port) return;
    event.preventDefault();
    callback(entry.proxy.username, entry.proxy.password);
  }

  private workspace(workspaceId: string): Promise<WorkspaceEntry> {
    let p = this.workspaces.get(workspaceId);
    if (!p) {
      p = this.createWorkspace(workspaceId);
      p.then((e) => settled.set(p!, e), () => this.workspaces.delete(workspaceId));
      this.workspaces.set(workspaceId, p);
    }
    return p;
  }

  private async createWorkspace(workspaceId: string): Promise<WorkspaceEntry> {
    const refusals = new Map<string, { message: string; at: number }>();
    const parent = this.deps.parent;
    const images = this.deps.images;
    const proxy = new BrowserProxy((host, port) => this.deps.dial(workspaceId, host, port), {
      onError: (err) => this.deps.logError(err.message, workspaceId),
      ...(parent ? { parent: (host: string, port: number) => parent(workspaceId, host, port) } : {}),
      ...(images ? { local: { host: IMAGE_HOST, respond: (method: string, path: string) => images.respond(workspaceId, method, path) } } : {}),
      onRefused: (host, port, message) => {
        const key = `${host.toLowerCase()}:${port}`;
        refusals.delete(key);
        refusals.set(key, { message, at: Date.now() });
        if (refusals.size > MAX_REFUSALS) refusals.delete(refusals.keys().next().value!);
      }
    });
    const port = await proxy.port();
    const ses = electronSession.fromPartition(partitionFor(workspaceId));
    // `<-loopback>` stops Chromium bypassing the proxy for localhost, which must reach the container's loopback.
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: `127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' });
    await ses.closeAllConnections();
    ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.setDisplayMediaRequestHandler((_req, cb) => cb({}));
    ses.webRequest.onBeforeRequest((details, cb) => {
      let ok = false;
      try {
        ok = ALLOWED_REQUEST_PROTOCOLS.has(new URL(details.url).protocol);
      } catch {
        ok = false;
      }
      cb({ cancel: !ok });
    });
    ses.on('will-download', (event, item) => {
      event.preventDefault();
      for (const t of this.tabs.values()) {
        if (t.workspaceId === workspaceId && !t.win.isDestroyed()) {
          t.win.webContents.send('browser:notice', { workspaceId, message: `Download blocked: ${item.getFilename()}` });
          break;
        }
      }
    });
    return { proxy, port, session: ses, refusals };
  }

  async open(win: BrowserWindow, workspaceId: string, url?: string, tabId?: string): Promise<{ tabId: string }> {
    if (!WORKSPACE_ID_RE.test(workspaceId)) throw new Error('bad workspace id');
    if (tabId !== undefined && !BROWSER_TAB_ID_RE.test(tabId)) throw new Error('bad tab id');
    if (tabId) {
      const existing = this.tabs.get(tabId);
      if (existing) {
        if (existing.workspaceId !== workspaceId) throw new Error('tab belongs to another workspace');
        // Renderers mount only the tabs main placed in their window.
        if (existing.win !== win) this.moveToWindow(tabId, win);
        this.sendState(existing);
        return { tabId };
      }
    }
    const id = tabId ?? `browser-${randomUUID()}`;
    const inFlight = this.pending.get(id);
    if (inFlight) {
      inFlight.closed = false;
      return inFlight.opening;
    }
    const entry = { opening: this.create(win, workspaceId, id, url), closed: false };
    this.pending.set(id, entry);
    try {
      await entry.opening;
    } finally {
      this.pending.delete(id);
    }
    if (entry.closed) this.drop(id);
    return { tabId: id };
  }

  private async create(win: BrowserWindow, workspaceId: string, id: string, url?: string): Promise<{ tabId: string }> {
    const start = url && (isBrowsableUrl(url) || url === 'about:blank') ? url : 'about:blank';
    await this.deps.assertSupported(workspaceId, start);
    await this.workspace(workspaceId);
    if (win.isDestroyed()) throw new Error('window closed');
    const view = new WebContentsView({
      webPreferences: {
        partition: partitionFor(workspaceId),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        webviewTag: false,
        spellcheck: false
      }
    });
    view.setBackgroundColor('#ffffff');
    view.setVisible(false);
    win.contentView.addChildView(view);
    const tab: Tab = { id, workspaceId, win, view, wcId: view.webContents.id };
    this.tabs.set(id, tab);
    this.viewOwners.set(tab.wcId, workspaceId);
    this.wire(tab);
    this.dropWithWindow(tab, win);
    void view.webContents.loadURL(start).catch(() => undefined);
    return { tabId: id };
  }

  private dropWithWindow(tab: Tab, win: BrowserWindow): void {
    win.once('closed', () => {
      if (tab.win === win) this.drop(tab.id);
    });
  }

  /** Re-parent a tab's view (pop-out windows, D235); hidden until the new window reports bounds. */
  moveToWindow(tabId: string, win: BrowserWindow): void {
    const t = this.tabs.get(tabId);
    if (!t || t.win === win || win.isDestroyed()) return;
    t.view.setVisible(false);
    if (!t.win.isDestroyed()) t.win.contentView.removeChildView(t.view);
    win.contentView.addChildView(t.view);
    t.win = win;
    this.dropWithWindow(t, win);
    this.sendState(t);
  }

  private wire(tab: Tab): void {
    const wc = tab.view.webContents;
    const push = (): void => this.sendState(tab);
    wc.setWindowOpenHandler(({ url }) => {
      if (isBrowsableUrl(url) && !tab.win.isDestroyed()) {
        tab.win.webContents.send('browser:openRequest', { workspaceId: tab.workspaceId, url });
      }
      return { action: 'deny' };
    });
    const blockNonWeb = (e: Electron.Event, url: string): void => {
      if (!isBrowsableUrl(url) && url !== 'about:blank') e.preventDefault();
    };
    wc.on('will-navigate', blockNonWeb);
    wc.on('will-redirect', blockNonWeb);
    wc.on('did-start-loading', () => {
      tab.error = undefined;
      push();
    });
    wc.on('did-stop-loading', push);
    wc.on('did-navigate', (_e, url, code) => {
      // Plain http: the gateway's 403 renders as the page; surface it as the error too.
      if (code === 403) tab.error = this.refusalFor(tab.workspaceId, url) ?? tab.error;
      push();
    });
    wc.on('did-navigate-in-page', push);
    wc.on('page-title-updated', push);
    wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      // -3 is ERR_ABORTED: a superseded navigation, not a failure.
      if (!isMainFrame || code === -3) return;
      // A refused CONNECT reaches Chromium only as a tunnel failure.
      tab.error = this.refusalFor(tab.workspaceId, url) ?? (description || `load failed (${code})`);
      push();
    });
    wc.on('render-process-gone', (_e, details) => {
      tab.error = `page crashed (${details.reason})`;
      push();
    });
  }

  private refusalFor(workspaceId: string, url: string): string | null {
    const key = destinationOf(url);
    const p = this.workspaces.get(workspaceId);
    const entry = p ? settled.get(p) : undefined;
    const hit = key ? entry?.refusals.get(key) : undefined;
    return hit && Date.now() - hit.at < REFUSAL_TTL_MS ? hit.message : null;
  }

  private sendState(tab: Tab): void {
    if (tab.win.isDestroyed() || tab.view.webContents.isDestroyed()) return;
    const wc = tab.view.webContents;
    const state: BrowserTabState = {
      url: wc.getURL(),
      title: wc.getTitle(),
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      ...(tab.error ? { error: tab.error } : {})
    };
    tab.win.webContents.send('browser:state', tab.id, state);
  }

  private tab(tabId: string): Tab {
    const t = typeof tabId === 'string' ? this.tabs.get(tabId) : undefined;
    if (!t) throw new Error('no such browser tab');
    return t;
  }

  navigate(tabId: string, url: string): void {
    if (typeof url !== 'string' || (!isBrowsableUrl(url) && url !== 'about:blank')) throw new Error('only http(s) addresses can be opened');
    void this.tab(tabId).view.webContents.loadURL(url).catch(() => undefined);
  }

  back(tabId: string): void {
    const h = this.tab(tabId).view.webContents.navigationHistory;
    if (h.canGoBack()) h.goBack();
  }

  forward(tabId: string): void {
    const h = this.tab(tabId).view.webContents.navigationHistory;
    if (h.canGoForward()) h.goForward();
  }

  reload(tabId: string): void {
    this.tab(tabId).view.webContents.reload();
  }

  devtools(tabId: string): void {
    this.tab(tabId).view.webContents.openDevTools({ mode: 'detach' });
  }

  /** Renderer CSS px within the window; null hides the view. A window that no longer holds the tab is ignored. */
  setBounds(tabId: string, rect: BrowserBounds | null, from?: BrowserWindow | null): void {
    const t = this.tabs.get(tabId);
    if (!t || t.win.isDestroyed() || (from && from !== t.win)) return;
    if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width < 1 || rect.height < 1) {
      t.view.setVisible(false);
      return;
    }
    const z = t.win.webContents.getZoomFactor();
    t.view.setBounds({
      x: Math.round(rect.x * z),
      y: Math.round(rect.y * z),
      width: Math.round(rect.width * z),
      height: Math.round(rect.height * z)
    });
    t.view.setVisible(true);
  }

  /** `from`: the requesting window; a close from a window the tab has moved out of is ignored. */
  close(tabId: string, from?: BrowserWindow | null): void {
    const t = this.tabs.get(tabId);
    if (t && from && from !== t.win) return;
    const p = this.pending.get(tabId);
    if (p) p.closed = true;
    this.drop(tabId);
  }

  private drop(tabId: string): void {
    const t = this.tabs.get(tabId);
    if (!t) return;
    this.tabs.delete(tabId);
    this.viewOwners.delete(t.wcId);
    if (!t.win.isDestroyed()) t.win.contentView.removeChildView(t.view);
    if (!t.view.webContents.isDestroyed()) t.view.webContents.close();
  }

  /** Workspace deleted: close its tabs and proxy; `clearStorage` wipes the partition. */
  async forgetWorkspace(workspaceId: string, clearStorage: boolean): Promise<void> {
    for (const t of [...this.tabs.values()]) if (t.workspaceId === workspaceId) this.drop(t.id);
    const p = this.workspaces.get(workspaceId);
    this.workspaces.delete(workspaceId);
    const entry = p ? await p.catch(() => null) : null;
    entry?.proxy.close();
    if (clearStorage && WORKSPACE_ID_RE.test(workspaceId)) {
      const ses = entry?.session ?? electronSession.fromPartition(partitionFor(workspaceId));
      await ses.clearStorageData();
      await ses.clearCache();
      await ses.clearAuthCache();
    }
  }

  dispose(): void {
    for (const id of [...this.tabs.keys()]) this.drop(id);
    for (const p of this.workspaces.values()) void p.then((e) => e.proxy.close(), () => undefined);
    this.workspaces.clear();
  }
}

