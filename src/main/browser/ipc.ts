import { BrowserWindow, ipcMain } from 'electron';
import type { BrowserBounds } from '../../preload/browserTypes.js';
import type { BrowserService } from './service.js';

export interface BrowserIpcDeps {
  /** Throws unless the renderer may open a browser at `url` for this workspace. */
  checkWorkspace(workspaceId: string, url?: string): Promise<void>;
}

function bounds(v: unknown): BrowserBounds | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  const n = (k: string): number => (typeof r[k] === 'number' ? (r[k] as number) : NaN);
  return { x: n('x'), y: n('y'), width: n('width'), height: n('height') };
}

export function registerBrowserIpc(service: BrowserService, deps: BrowserIpcDeps): void {
  ipcMain.handle('browser:open', async (e, workspaceId: string, url?: string, tabId?: string): Promise<{ tabId: string }> => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) throw new Error('no window');
    if (typeof workspaceId !== 'string') throw new Error('bad workspace id');
    const start = typeof url === 'string' ? url : undefined;
    await deps.checkWorkspace(workspaceId, start);
    return service.open(win, workspaceId, start, typeof tabId === 'string' ? tabId : undefined);
  });
  ipcMain.handle('browser:navigate', (_e, tabId: string, url: string) => service.navigate(tabId, url));
  ipcMain.handle('browser:back', (_e, tabId: string) => service.back(tabId));
  ipcMain.handle('browser:forward', (_e, tabId: string) => service.forward(tabId));
  ipcMain.handle('browser:reload', (_e, tabId: string) => service.reload(tabId));
  ipcMain.handle('browser:devtools', (_e, tabId: string) => service.devtools(tabId));
  ipcMain.handle('browser:setBounds', (e, tabId: string, rect: unknown) =>
    service.setBounds(tabId, bounds(rect), BrowserWindow.fromWebContents(e.sender))
  );
  ipcMain.handle('browser:close', (e, tabId: string) => service.close(tabId, BrowserWindow.fromWebContents(e.sender)));
}
