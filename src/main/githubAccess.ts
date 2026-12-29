// Per-workspace GitHub access behind github:setWorkspaceAccess and
// github:workspaceAccess. Writes run under withAwsRolesLock, the lock every
// manifest writer takes, so no stale read-modify-write can restore access.
// The form saves permanent rules and the policy; temporary rows belong to
// access requests (accessRequests.ts) and survive a form save.

import { withAwsRolesLock } from './awsRoles.js';
import {
  MAX_GITHUB_RULES,
  liveRules,
  resolveGithubTokenLifetime,
  type GithubAccess,
  type GithubRule,
  type GithubTokenLifetime,
  type GithubTokenLifetimeOverride,
  type GithubTokenLifetimeView,
  type GithubWorkspaceAccessView
} from '../preload/githubTokenTypes.js';

export interface GithubAccessManifest {
  id: string;
  kind: string;
  githubAccess?: GithubAccess;
  githubTokenLifetime?: GithubTokenLifetimeOverride;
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
  /** config.json `githubTokens`; defaults when absent. */
  globalLifetime?: () => Promise<GithubTokenLifetimeOverride>;
  now?: () => number;
}

const permanent = (r: GithubRule): GithubRule => ({ pattern: r.pattern, public: r.public, private: r.private, level: r.level, expiresAt: null });
const ruleKey = (r: GithubRule): string => `${r.pattern}\n${r.public}\n${r.private}\n${r.level}`;
const permanentOf = (a: GithubAccess | null | undefined): GithubRule[] => (a?.rules ?? []).filter((r) => r.expiresAt === null).map(permanent);

/**
 * Live temporary rows from disk, then the form's permanent rules; undefined when nothing is left.
 * With `opened` (what the edit form loaded), permanent rules written since then (Forever approvals)
 * are kept unless the form has them, and the disk policy is kept unless the form changed it.
 */
export function mergeFormAccess(onDisk: GithubAccess | undefined, form: GithubAccess | null, now: number, opened?: GithubAccess | null): GithubAccess | undefined {
  const temporary = (onDisk?.rules ?? []).filter((r) => r.expiresAt !== null && r.expiresAt > now);
  const formRules = permanentOf(form);
  let since: GithubRule[] = [];
  let requests = form?.requests;
  if (opened !== undefined) {
    const known = new Set([...permanentOf(opened), ...formRules].map(ruleKey));
    since = permanentOf(onDisk).filter((r) => !known.has(ruleKey(r)));
    if ((form?.requests ?? 'ask') === (opened?.requests ?? 'ask')) requests = onDisk?.requests;
  }
  const rules = [...temporary, ...since, ...formRules];
  if (rules.length > MAX_GITHUB_RULES) throw new Error(`At most ${MAX_GITHUB_RULES} rules, counting approvals made while the form was open.`);
  if (rules.length === 0 && !requests) return undefined;
  return { rules, ...(requests ? { requests } : {}) };
}

export function createGithubAccess<M extends GithubAccessManifest>(deps: GithubAccessDeps<M>) {
  const now = deps.now ?? Date.now;
  const globalLifetime = async (): Promise<GithubTokenLifetimeOverride> => (deps.globalLifetime ? await deps.globalLifetime() : {});
  return {
    /** The lifetime tokens for `id` are issued with: the workspace's override over the global setting. */
    async lifetime(id: string): Promise<GithubTokenLifetime> {
      const m = await deps.readManifest(id);
      return resolveGithubTokenLifetime(await globalLifetime(), m?.githubTokenLifetime);
    },

    async workspaceTokenLifetime(id: string): Promise<GithubTokenLifetimeView | null> {
      const m = await deps.readManifest(id);
      if (!m || m.kind !== 'container') return null;
      const global = await globalLifetime();
      return { global, workspace: { ...(m.githubTokenLifetime ?? {}) }, effective: resolveGithubTokenLifetime(global, m.githubTokenLifetime) };
    },

    /** Applies to tokens issued from now on; null or empty clears the override. */
    setWorkspaceTokenLifetime(id: string, value: GithubTokenLifetimeOverride | null): Promise<void> {
      return withAwsRolesLock(async () => {
        const m = await deps.readManifest(id);
        if (!m) throw new Error('No such workspace');
        if (m.kind !== 'container') throw new Error('GitHub access is only available in container workspaces');
        await deps.writeManifest({ ...m, githubTokenLifetime: value && Object.keys(value).length ? { ...value } : undefined });
        deps.onChanged(id);
      });
    },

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

    /** `opened`: the access the edit form loaded, so rules written since then survive the save. */
    setWorkspaceAccess(id: string, access: GithubAccess | null, opened?: GithubAccess | null): Promise<void> {
      return withAwsRolesLock(async () => {
        const m = await deps.readManifest(id);
        if (!m) throw new Error('No such workspace');
        if (m.kind !== 'container') throw new Error('GitHub access is only available in container workspaces');
        const next = mergeFormAccess(m.githubAccess, access, now(), opened);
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
