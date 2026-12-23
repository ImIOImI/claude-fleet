// The renderer-facing aws:* IPC (Settings → Account → AWS). Responses are
// AwsStatus / AwsSignInStart / AwsSignInPoll / AwsSettingsView only; tokens,
// the client secret, the device code and credentials stay in main.

import type { IpcHandleLike } from './vaultIpc.js';
import type { AwsSettingsView, AwsSignInPoll, AwsSignInStart, AwsStatus } from '../preload/awsTypes.js';

export const AWS_CHANNELS = [
  'aws:status',
  'aws:signInStart',
  'aws:signInPoll',
  'aws:signInCancel',
  'aws:signOut',
  'aws:getSettings',
  'aws:putSettings'
] as const;

export interface AwsIpcApi {
  status(opts?: { refresh?: boolean }): Promise<AwsStatus>;
  signInStart(): Promise<AwsSignInStart>;
  signInPoll(): Promise<AwsSignInPoll>;
  signInCancel(): void;
  signOut(): Promise<void>;
  getSettings(): Promise<AwsSettingsView>;
  /** Validates; throws without writing on anything invalid. */
  putSettings(raw: unknown): Promise<AwsSettingsView>;
}

const SIGN_IN_FIELDS = ['startUrl', 'ssoRegion', 'baseAccountId', 'basePermissionSet'] as const;

export function registerAwsIpc(ipc: IpcHandleLike, svc: AwsIpcApi): void {
  ipc.handle('aws:status', (_e, opts: unknown) => {
    const refresh =
      typeof opts === 'object' && opts !== null && Object.hasOwn(opts, 'refresh') && (opts as { refresh?: unknown }).refresh === true;
    return svc.status({ refresh });
  });
  ipc.handle('aws:signInStart', () => svc.signInStart());
  ipc.handle('aws:signInPoll', () => svc.signInPoll());
  ipc.handle('aws:signInCancel', () => {
    svc.signInCancel();
  });
  ipc.handle('aws:signOut', async () => {
    await svc.signOut();
  });
  ipc.handle('aws:getSettings', () => svc.getSettings());
  ipc.handle('aws:putSettings', (_e, raw: unknown) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('invalid AWS settings');
    // Only own sign-in fields are forwarded; anything else (roles, prototype keys) is dropped.
    const picked: Record<string, unknown> = {};
    for (const k of SIGN_IN_FIELDS) if (Object.hasOwn(raw, k)) picked[k] = (raw as Record<string, unknown>)[k];
    return svc.putSettings(picked);
  });
}
