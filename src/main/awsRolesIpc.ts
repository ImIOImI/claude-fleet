// The renderer-facing role catalog and workspace-assignment channels (aws:*).
// No response carries a credential.

import type { IpcHandleLike } from './vaultIpc.js';
import { assertRendererWorkspaceId } from './vaultScopes.js';
import type { AwsRoles } from './awsRoles.js';

export const AWS_ROLE_CHANNELS = [
  'aws:listRoles',
  'aws:putRole',
  'aws:deleteRole',
  'aws:setWorkspaceRoles',
  'aws:workspaceRoles'
] as const;

const ROLE_FIELDS = ['name', 'roleArn', 'region', 'durationSec'] as const;

export function registerAwsRolesIpc(ipc: IpcHandleLike, svc: AwsRoles): void {
  ipc.handle('aws:listRoles', () => svc.listRoles());
  ipc.handle('aws:putRole', async (_e, raw: unknown, previousName: unknown) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('invalid AWS role');
    if (previousName !== undefined && previousName !== null && typeof previousName !== 'string') throw new Error('invalid AWS role name');
    const picked: Record<string, unknown> = {};
    for (const k of ROLE_FIELDS) if (Object.hasOwn(raw, k)) picked[k] = (raw as Record<string, unknown>)[k];
    await svc.putRole(picked, previousName ?? null);
    return svc.listRoles();
  });
  ipc.handle('aws:deleteRole', async (_e, name: unknown) => {
    await svc.deleteRole(name);
    return svc.listRoles();
  });
  ipc.handle('aws:setWorkspaceRoles', async (_e, workspaceId: unknown, roles: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    await svc.setWorkspaceRoles(workspaceId, roles);
  });
  ipc.handle('aws:workspaceRoles', (_e, workspaceId: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    return svc.workspaceRoles(workspaceId);
  });
}
