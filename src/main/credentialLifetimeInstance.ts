// The app's one set of short credential lifetimes (set_credential_lifetime), its
// MCP tools, the credentials:* channels behind the app banner, and the audit rows.

import { BrowserWindow, ipcMain } from 'electron';
import { createCredentialLifetimes, type CredentialLifetimes } from './credentialLifetime.js';
import { readWorkspaceManifest } from './workspaces.js';
import { setCredentialLifetimeHandlers } from './mcpServer.js';
import { assertRendererWorkspaceId } from './vaultScopes.js';
import { logError } from './errorLog.js';

let lifetimes: CredentialLifetimes | null = null;

function push(): void {
  const all = getCredentialLifetimes().all();
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
    try {
      w.webContents.send('credentials:lifetimeOverrides', all);
    } catch {
      /* mid-teardown */
    }
  }
}

export function getCredentialLifetimes(): CredentialLifetimes {
  lifetimes ??= createCredentialLifetimes({
    kind: async (id) => (await readWorkspaceManifest(id).catch(() => null))?.kind ?? null,
    onChanged: () => push()
  });
  return lifetimes;
}

/** An override that lapses by itself is only noticed when read: push at each end time so the banner goes. */
function pushAtEnd(until: string): void {
  setTimeout(() => {
    getCredentialLifetimes().all();
    push();
  }, Math.max(0, Date.parse(until) - Date.now()) + 100).unref?.();
}

const audit = (workspaceId: string, message: string, extra: Record<string, unknown>): void =>
  logError({ source: 'main', type: 'credential-lifetime', level: 'info', message, workspaceId, extra });

export function installCredentialLifetimes(): void {
  const lt = getCredentialLifetimes();
  setCredentialLifetimeHandlers({
    set: async (id, args) => {
      const o = await lt.set(id, args);
      pushAtEnd(o.until);
      audit(id, `short ${o.provider} credential lifetime set: ${o.seconds} s until ${o.until}`, { provider: o.provider, seconds: o.seconds, until: o.until, by: 'agent' });
      return o;
    },
    clear: async (id, provider) => {
      const r = lt.clear(id, provider);
      if (r.cleared.length) audit(id, `short credential lifetime cleared: ${r.cleared.join(', ')}`, { cleared: r.cleared, by: 'agent' });
      return r;
    }
  });
  ipcMain.handle('credentials:lifetimeOverrides', () => lt.all());
  ipcMain.handle('credentials:clearLifetimeOverride', (_e, workspaceId: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    const r = lt.clear(workspaceId);
    if (r.cleared.length) audit(workspaceId, `short credential lifetime cleared: ${r.cleared.join(', ')}`, { cleared: r.cleared, by: 'user' });
    return r;
  });
}
