// Per-workspace GitHub access behind github:setWorkspaceAccess and
// github:workspaceAccess. Writes run under withAwsRolesLock, the lock every
// manifest writer takes, so no stale read-modify-write can restore access.
// The form saves permanent rules and the policy; temporary rows belong to
// access requests (accessRequests.ts) and survive a form save.

import { withAwsRolesLock } from './awsRoles.js';
import { liveRules, type GithubAccess, type GithubRule, type GithubWorkspaceAccessView } from '../preload/githubTokenTypes.js';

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
  /** Access changed: revoke outstanding tokens the new rules no longer cover. */
  accessChanged: (id: string, next: GithubAccess | undefined) => void;
  usage: (id: string) => GithubTokenUsage;
  onChanged: (id: string) => void;
  now?: () => number;
}

const permanent = (r: GithubRule): GithubRule => ({ pattern: r.pattern, public: r.public, private: r.private, level: r.level, expiresAt: null });

/** Live temporary rows from disk, then the form's permanent rules; undefined when nothing is left. */
export function mergeFormAccess(onDisk: GithubAccess | undefined, form: GithubAccess | null, now: number): GithubAccess | undefined {
  const temporary = (onDisk?.rules ?? []).filter((r) => r.expiresAt !== null && r.expiresAt > now);
  const rules = [...temporary, ...(form?.rules ?? []).filter((r) => r.expiresAt === null).map(permanent)];
  const requests = form?.requests;
  if (rules.length === 0 && !requests) return undefined;
  return { rules, ...(requests ? { requests } : {}) };
}

export function createGithubAccess<M extends GithubAccessManifest>(deps: GithubAccessDeps<M>) {
  const now = deps.now ?? Date.now;
  return {
    /** Read-modify-write of `githubAccess` under the manifest lock; null when the workspace is gone or isn't a container. */
    updateAccess(id: string, fn: (m: M) => GithubAccess | undefined): Promise<M | null> {
      return withAwsRolesLock(async () => {
        const m = await deps.readManifest(id);
        if (!m || m.kind !== 'container') return null;
        const next = fn(m);
        const written = { ...m, githubAccess: next };
        await deps.writeManifest(written);
        deps.accessChanged(id, next);
        deps.onChanged(id);
        return written;
      });
    },

    setWorkspaceAccess(id: string, access: GithubAccess | null): Promise<void> {
      return withAwsRolesLock(async () => {
        const m = await deps.readManifest(id);
        if (!m) throw new Error('No such workspace');
        if (m.kind !== 'container') throw new Error('GitHub access is only available in container workspaces');
        const next = mergeFormAccess(m.githubAccess, access, now());
        await deps.writeManifest({ ...m, githubAccess: next });
        deps.accessChanged(id, next);
        deps.onChanged(id);
      });
    },

    async workspaceAccess(id: string): Promise<GithubWorkspaceAccessView | null> {
      const m = await deps.readManifest(id);
      if (!m || m.kind !== 'container') return null;
      return { rules: liveRules(m.githubAccess, now()), requests: m.githubAccess?.requests ?? 'ask', ...deps.usage(id) };
    }
  };
}

export type GithubAccessService = ReturnType<typeof createGithubAccess>;
