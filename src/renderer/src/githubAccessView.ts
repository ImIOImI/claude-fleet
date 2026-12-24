// Pure rules for a workspace's GitHub access: the form's repository list, the
// rail's GitHub section and Settings → Account's client secret and notices.
import {
  DEFAULT_GITHUB_ACCESS_LEVEL,
  MAX_GITHUB_REPOSITORIES,
  parseGithubRepo,
  type GithubAccess,
  type GithubAccessLevel,
  type GithubClientSecretStatus,
  type GithubReadiness,
  type GithubWorkspaceAccessView
} from '../../preload/githubTokenTypes';
import { githubClientIdKind } from '../../preload/githubClientId';

export const LEVELS: ReadonlyArray<{ value: GithubAccessLevel; label: string }> = [
  { value: 'read', label: 'Read' },
  { value: 'write', label: 'Write' },
  { value: 'write-prs', label: 'Write + PRs & issues' }
];

export const DEFAULT_LEVEL: GithubAccessLevel = DEFAULT_GITHUB_ACCESS_LEVEL;

export function levelLabel(level: GithubAccessLevel): string {
  return LEVELS.find((l) => l.value === level)?.label ?? level;
}

/** Lowercased `owner/repo` from typed text or a github.com URL, or null. */
export function normalizeRepo(input: string): string | null {
  const s = input
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\/+$/, '');
  return parseGithubRepo(s);
}

/** Why `input` can't be added, or null. */
export function repoError(input: string, existing: readonly string[]): string | null {
  if (input.trim() === '') return 'Enter a repository as owner/repo.';
  if (input.includes('*')) return 'Wildcards aren’t allowed. List each repository.';
  const r = normalizeRepo(input);
  if (!r) return 'Use owner/repo, e.g. octo-org/api.';
  if (existing.includes(r)) return `${r} is already in the list.`;
  if (existing.length >= MAX_GITHUB_REPOSITORIES) return `At most ${MAX_GITHUB_REPOSITORIES} repositories.`;
  return null;
}

export function addRepo(list: readonly string[], input: string): { list: string[]; error: string | null } {
  const error = repoError(input, list);
  const r = normalizeRepo(input);
  return error || !r ? { list: [...list], error } : { list: [...list, r], error: null };
}

export function removeRepo(list: readonly string[], repo: string): string[] {
  return list.filter((r) => r !== repo);
}

/** The access a form's state stands for: no repositories means none. */
export function accessFrom(repositories: readonly string[], level: GithubAccessLevel): GithubAccess | null {
  return repositories.length > 0 ? { repositories: [...repositories], level } : null;
}

export function sameAccess(a: GithubAccess | null | undefined, b: GithubAccess | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.level === b.level && a.repositories.length === b.repositories.length && a.repositories.every((r, i) => r === b.repositories[i]);
}

/**
 * The form's `githubAccess` to save: undefined sends nothing, null clears. Edit
 * forms send only when the user changed it, so an unchanged form can't revert a
 * write made while it was open; a create sends only when access was set.
 */
export function formGithubAccess(
  mode: 'create' | 'edit',
  opened: GithubAccess | null,
  current: GithubAccess | null
): GithubAccess | null | undefined {
  if (mode === 'create') return current ?? undefined;
  return sameAccess(opened, current) ? undefined : current;
}

/** The rail's usage row, or null until it has loaded for `workspaceId`. */
export function railAccess(
  loaded: { workspaceId: string; view: GithubWorkspaceAccessView | null } | null,
  workspaceId: string
): GithubWorkspaceAccessView | null {
  return loaded?.workspaceId === workspaceId ? loaded.view : null;
}

type AccessWorkspace = { kind: string; githubAccess?: GithubAccess | null };

export function hasGithubAccess(w: AccessWorkspace | null | undefined): boolean {
  return !!w && w.kind === 'container' && (w.githubAccess?.repositories.length ?? 0) > 0;
}

export function tokensLine(n: number): string {
  return `${n} ${n === 1 ? 'token' : 'tokens'} in the last hour`;
}

export function lastUsedLine(at: number | null, now: number): string {
  if (at === null) return 'not used yet';
  const m = Math.floor((now - at) / 60_000);
  if (m < 1) return 'last used just now';
  if (m < 60) return `last used ${m}m ago`;
  const h = Math.floor(m / 60);
  return `last used ${h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`} ago`;
}

export function outstandingLine(n: number): string | null {
  return n > 0 ? `${n} in use` : null;
}

/** "as @login" once workspaces can get tokens; null otherwise. */
export function actingAsLine(r: GithubReadiness | null): string | null {
  return r?.ok && r.login ? `as @${r.login}` : null;
}

/** Why git and gh can't get tokens now; null while loading or when they can. */
export function readinessBlock(r: GithubReadiness | null): string | null {
  return r && !r.ok ? r.message : null;
}

/** Settings → Account: a client ID that can't give workspaces tokens. */
export function clientIdKindNotice(clientId: string | null): string | null {
  if (!clientId) return null;
  const kind = githubClientIdKind(clientId);
  if (kind === 'github-app') return null;
  const what = kind === 'oauth-app' ? 'an OAuth App' : "not a GitHub App's";
  return `This client ID is ${what}. Desktop sign-in works, but workspaces need a GitHub App client ID (Iv…) with expiring user tokens.`;
}

/** Inline mirror of main's check; empty is not an error (Save stays disabled). */
export function clientSecretDraftError(draft: string): string | null {
  const t = draft.trim();
  if (!t || /^[A-Za-z0-9_-]{20,128}$/.test(t)) return null;
  return "That isn't a GitHub client secret. Generate one on the GitHub App's settings page.";
}

export function clientSecretLine(s: GithubClientSecretStatus | null): string | null {
  if (!s?.saved) return null;
  return s.forCurrentClientId ? 'Saved' : 'Saved for a different client ID. Paste this App’s secret.';
}

export const RAIL_REFRESH_MS = 30_000;
