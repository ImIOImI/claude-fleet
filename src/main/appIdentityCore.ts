// The app displays as "Fleet" (electron-builder productName) but keeps the
// identity existing installs were created under. Electron derives the app name
// from the packaged productName, and from the name the default userData folder
// and, on macOS/Linux, the "<name> Safe Storage" keyring entry that encrypts
// the vault. Pinning both to the legacy name keeps workspaces, history and
// secrets across the rename (#366).
import { join } from 'node:path';

export const LEGACY_APP_NAME = 'claude-fleet';

/** userData is null when --user-data-dir already chose it (e2e, ui:shot). */
export function legacyIdentity(o: { appData: string; hasUserDataSwitch: boolean }): { name: string; userData: string | null } {
  return { name: LEGACY_APP_NAME, userData: o.hasUserDataSwitch ? null : join(o.appData, LEGACY_APP_NAME) };
}
