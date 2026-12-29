// The app's role catalog service and credential broker, wired to config.json,
// the manifests, the per-workspace MCP dirs and the AWS sign-in.

import { app, BrowserWindow } from 'electron';
import { getAwsRoles, getAwsSettings, setAwsRoles } from './config.js';
import { listWorkspaceManifests, readWorkspaceManifest, writeWorkspaceManifestAwsRoles } from './workspaces.js';
import { writeAwsFiles } from './aws/configWriter.js';
import { AwsCredBroker } from './aws/credBroker.js';
import { createStsAssumeRole } from './aws/stsAssumeRole.js';
import { getAwsSsoService } from './aws/ssoServiceInstance.js';
import { createAwsRoles, type AwsRoles } from './awsRoles.js';
import { mcpWorkspaceSocketDir, MCP_TCP_PORT } from './mcpSocket.js';
import { setAwsCredentialsHandler } from './mcpServer.js';
import { getCredentialLifetimes } from './credentialLifetimeInstance.js';
import { logError } from './errorLog.js';
import type { AwsChange } from '../preload/awsTypes.js';

let broker: AwsCredBroker | null = null;
let roles: AwsRoles | null = null;

function broadcast(change: AwsChange): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
    try {
      w.webContents.send('aws:changed', change);
    } catch {
      /* mid-teardown */
    }
  }
}

export function getAwsCredBroker(): AwsCredBroker {
  broker ??= new AwsCredBroker({
    baseSource: getAwsSsoService(),
    assumeRole: createStsAssumeRole(),
    readWorkspace: readWorkspaceManifest,
    readCatalog: async () => ({ roles: await getAwsRoles(), basePermissionSet: (await getAwsSettings())?.basePermissionSet ?? '' }),
    reportedLifetimeSeconds: (id) => getCredentialLifetimes().seconds(id, 'aws'),
    log: (e) => {
      if (e.outcome === 'cached' || e.outcome === 'denied') return;
      logError({
        source: 'main',
        type: 'aws-credentials',
        level: e.outcome === 'issued' ? 'info' : 'warn',
        message: `aws credentials for profile ${e.profile}: ${e.outcome}${e.code ? ` (${e.code})` : ''}`,
        workspaceId: e.workspaceId,
        extra: {
          profile: e.profile, outcome: e.outcome, ...(e.expiresAt ? { expiresAt: e.expiresAt } : {}), ...(e.code ? { code: e.code } : {}),
          ...(e.reportedSeconds !== undefined ? { reportedSeconds: e.reportedSeconds } : {})
        }
      });
    },
    onDenied: (e) =>
      logError({
        source: 'main',
        type: 'aws-assume-role-denied',
        level: 'warn',
        message: `AWS refused role ${e.profile}: ${e.code}`,
        workspaceId: e.workspaceId,
        extra: { profile: e.profile, code: e.code }
      })
  });
  return broker;
}

export function getAwsRolesService(): AwsRoles {
  roles ??= createAwsRoles({
    getRoles: getAwsRoles,
    setRoles: setAwsRoles,
    listManifests: listWorkspaceManifests,
    readManifest: readWorkspaceManifest,
    writeManifest: writeWorkspaceManifestAwsRoles,
    writeFiles: (id, entries) => writeAwsFiles(mcpWorkspaceSocketDir(app.getPath('userData'), id), entries, { tcpPort: MCP_TCP_PORT }),
    profileUsage: (id, p) => getAwsCredBroker().profileUsage(id, p),
    onChanged: () => broadcast({ cause: 'roles' })
  });
  return roles;
}

/** Answer `fleet/awsCredentials` on the MCP listeners; drop cached credentials on sign-out. */
export function installAwsCredentials(): void {
  const b = getAwsCredBroker();
  setAwsCredentialsHandler((callerId, params) => b.credentials(callerId, params));
  getAwsSsoService().onChange(({ cause }) => {
    if (cause === 'sign-out') b.forget();
  });
}

/** Best-effort rewrite of one workspace's aws-config and helper. */
export function refreshAwsFiles(id: string): void {
  getAwsRolesService()
    .refreshWorkspace(id)
    .catch((e: unknown) =>
      logError({ source: 'main', type: 'aws-config-write', level: 'warn', message: String(e), workspaceId: id })
    );
}
