// Role catalog and per-workspace assignment operations behind the aws:* role
// channels. Every catalog or assignment write runs under one lock, so a rename
// and the manifests that follow it land together, and each change rewrites the
// affected workspaces' aws-config.

import {
  assignedEntries,
  parseRoleArn,
  removeRole,
  renameInAssignment,
  roleUsage,
  upsertRole,
  validateAssignment
} from './aws/catalog.js';
import type { AwsRoleEntry } from './aws/types.js';
import type { ProfileUsage } from './aws/credBroker.js';
import type { AwsRoleUsageView, AwsWorkspaceRoleView } from '../preload/awsTypes.js';

export interface AwsRolesManifest {
  id: string;
  kind: string;
  awsRoles?: string[];
}

export interface AwsRolesDeps<M extends AwsRolesManifest> {
  getRoles: () => Promise<AwsRoleEntry[]>;
  setRoles: (roles: AwsRoleEntry[]) => Promise<void>;
  listManifests: () => Promise<M[]>;
  readManifest: (id: string) => Promise<M | null>;
  writeManifest: (m: M) => Promise<void>;
  /** Rewrite aws-config (and the helper) in the workspace's MCP dir. */
  writeFiles: (id: string, roles: AwsRoleEntry[]) => Promise<void>;
  profileUsage: (id: string, profile: string) => ProfileUsage;
  onChanged: () => void;
}

let lock: Promise<unknown> = Promise.resolve();

/** Serializes catalog and assignment writes, and manifest edits that must not drop `awsRoles`. */
export function withAwsRolesLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = lock.catch(() => undefined).then(fn);
  lock = next.catch(() => undefined);
  return next;
}

export function createAwsRoles<M extends AwsRolesManifest>(deps: AwsRolesDeps<M>) {
  const containers = async (): Promise<M[]> => (await deps.listManifests()).filter((m) => m.kind === 'container');

  async function refreshLocked(m: M, roles: AwsRoleEntry[]): Promise<void> {
    await deps.writeFiles(m.id, assignedEntries(m.awsRoles, roles));
  }

  return {
    async listRoles(): Promise<AwsRoleUsageView[]> {
      const [roles, all] = await Promise.all([deps.getRoles(), containers()]);
      const usage = roleUsage(all);
      return roles.map((r) => ({ ...r, usedBy: usage.get(r.name) ?? 0 }));
    },

    /** Add a role, or edit the one named `previousName` (renaming every assignment with it). */
    putRole(raw: unknown, previousName?: string | null): Promise<void> {
      return withAwsRolesLock(async () => {
        const { roles, rename } = upsertRole(await deps.getRoles(), raw, previousName);
        await deps.setRoles(roles);
        const name = rename?.to ?? (raw as { name: string }).name.trim();
        for (const m of await containers()) {
          const renamed = rename ? renameInAssignment(m.awsRoles, rename.from, rename.to) : null;
          const next = renamed ? { ...m, awsRoles: renamed } : m;
          if (renamed) await deps.writeManifest(next);
          if (next.awsRoles?.includes(name)) await refreshLocked(next, roles);
        }
        deps.onChanged();
      });
    },

    deleteRole(name: unknown): Promise<void> {
      return withAwsRolesLock(async () => {
        if (typeof name !== 'string') throw new Error('AWS role name must be a string');
        await deps.setRoles(removeRole(await deps.getRoles(), name, roleUsage(await containers())));
        deps.onChanged();
      });
    },

    setWorkspaceRoles(id: string, raw: unknown): Promise<void> {
      return withAwsRolesLock(async () => {
        const m = await deps.readManifest(id);
        if (!m) throw new Error('No such workspace');
        if (m.kind !== 'container') throw new Error('AWS roles are only available in container workspaces');
        const roles = await deps.getRoles();
        const names = validateAssignment(raw, roles);
        const next = { ...m, awsRoles: names.length ? names : undefined };
        await deps.writeManifest(next);
        await refreshLocked(next, roles);
        deps.onChanged();
      });
    },

    async workspaceRoles(id: string): Promise<AwsWorkspaceRoleView[]> {
      const m = await deps.readManifest(id);
      if (!m || m.kind !== 'container') return [];
      const roles = await deps.getRoles();
      return assignedEntries(m.awsRoles, roles).map((r, i) => {
        const arn = parseRoleArn(r.roleArn);
        return {
          name: r.name,
          accountId: arn?.accountId ?? '',
          roleName: arn?.roleName ?? '',
          isDefault: i === 0,
          ...deps.profileUsage(id, r.name)
        };
      });
    },

    /** Rewrite one container workspace's files (app start, create, MCP dir rebuilt). */
    refreshWorkspace(id: string): Promise<void> {
      return withAwsRolesLock(async () => {
        const m = await deps.readManifest(id);
        if (m?.kind === 'container') await refreshLocked(m, await deps.getRoles());
      });
    }
  };
}

export type AwsRoles = ReturnType<typeof createAwsRoles>;
