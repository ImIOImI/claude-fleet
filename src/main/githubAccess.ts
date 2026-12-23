// Per-workspace GitHub access behind github:setWorkspaceAccess and
// github:workspaceAccess. Writes run under withAwsRolesLock, the lock every
// manifest writer takes, so no stale read-modify-write can restore access.

import { withAwsRolesLock } from './awsRoles.js';
import type { GithubAccess, GithubWorkspaceAccessView } from '../preload/githubTokenTypes.js';

export interface GithubAccessManifest {
  id: string;
  kind: string;
  githubAccess?: GithubAccess;
}

export interface GithubTokenUsage {
  issuedLastHour: number;
  lastUsedAt: number | null;
  outstanding: number;
}

export interface GithubAccessDeps<M extends GithubAccessManifest> {
  readManifest: (id: string) => Promise<M | null>;
  /** Writes the manifest verbatim; called under withAwsRolesLock. */
  writeManifest: (m: M) => Promise<void>;
  /** Access changed: revoke outstanding tokens the new access no longer covers. */
  accessChanged: (id: string, next: GithubAccess | undefined, prev: GithubAccess | undefined) => void;
  usage: (id: string) => GithubTokenUsage;
  onChanged: (id: string) => void;
}

export function createGithubAccess<M extends GithubAccessManifest>(deps: GithubAccessDeps<M>) {
  return {
    setWorkspaceAccess(id: string, access: GithubAccess | null): Promise<void> {
      return withAwsRolesLock(async () => {
        const m = await deps.readManifest(id);
        if (!m) throw new Error('No such workspace');
        if (m.kind !== 'container') throw new Error('GitHub access is only available in container workspaces');
        const prev = m.githubAccess;
        await deps.writeManifest({ ...m, githubAccess: access ?? undefined });
        deps.accessChanged(id, access ?? undefined, prev);
        deps.onChanged(id);
      });
    },

    async workspaceAccess(id: string): Promise<GithubWorkspaceAccessView | null> {
      const m = await deps.readManifest(id);
      if (!m || m.kind !== 'container' || !m.githubAccess) return null;
      return { repositories: [...m.githubAccess.repositories], level: m.githubAccess.level, ...deps.usage(id) };
    }
  };
}

export type GithubAccessService = ReturnType<typeof createGithubAccess>;
