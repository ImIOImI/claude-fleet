// Background loadout update check: re-pulls every source's index on a timer and
// tells the renderer which installed loadouts have a newer version, per
// workspace. Nothing is installed; the Library still needs an Update ↑ click.

import { BrowserWindow } from 'electron';
import { allRemote, lastAllRemote } from './loadoutSources.js';
import { listWorkspaceManifests } from './workspaces.js';
import { updatesByWorkspace } from './ociCore.js';
import { logError } from './errorLog.js';

export const UPDATE_CHECK_INTERVAL_MS = 30 * 60_000;
const FIRST_CHECK_DELAY_MS = 60_000;

let snapshot: Record<string, string[]> = {};

export function loadoutUpdates(): Record<string, string[]> {
  return snapshot;
}

/** Recompute against the last fetched indexes (after a catalog load, install or uninstall), or re-pull them first. */
export async function recomputeLoadoutUpdates(opts: { refresh?: boolean } = {}): Promise<Record<string, string[]>> {
  const remote = opts.refresh ? await allRemote() : lastAllRemote();
  const manifests = await listWorkspaceManifests();
  const next = updatesByWorkspace(
    manifests.map((m) => ({ id: m.id, installed: (m.installedLoadouts ?? []).map((l) => ({ id: l.id, version: l.version })) })),
    remote
  );
  if (JSON.stringify(next) !== JSON.stringify(snapshot)) {
    snapshot = next;
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('loadouts:updatesChanged', snapshot);
    }
  }
  return snapshot;
}

export function startLoadoutUpdateChecks(): () => void {
  const run = (): void =>
    void recomputeLoadoutUpdates({ refresh: true }).catch((err: Error) =>
      logError({ source: 'main', type: 'loadoutUpdates.check', level: 'warn', message: err.message, stack: err.stack })
    );
  const first = setTimeout(run, FIRST_CHECK_DELAY_MS);
  const every = setInterval(run, UPDATE_CHECK_INTERVAL_MS);
  first.unref?.();
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
