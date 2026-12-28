// Pure rules for a workspace's GitHub access: the form's rules table, the
// access-request popup, the rail's GitHub section and Settings → Account's
// client secret and notices.
import {
  DEFAULT_GITHUB_ACCESS_LEVEL,
  GITHUB_GRANT_DURATIONS,
  MAX_GITHUB_RULES,
  PATTERN_RULE,
  liveRules,
  parseGithubPattern,
  togglesAllow,
  type GithubAccess,
  type GithubAccessLevel,
  type GithubClientSecretStatus,
  type GithubGrantDuration,
  type GithubReadiness,
  type GithubRequestPolicy,
  type GithubRule,
  type GithubWorkspaceAccessView,
  type RepoVisibility
} from '../../preload/githubTokenTypes';
import { githubClientIdKind } from '../../preload/githubClientId';

export const LEVELS: ReadonlyArray<{ value: GithubAccessLevel; label: string }> = [
  { value: 'read', label: 'Read' },
  { value: 'write', label: 'Write' },
  { value: 'write-prs', label: 'Write + PRs' },
  { value: 'write-ci', label: 'Write + PRs + CI' }
];

export const CI_LEVEL_WARNING = "Lets this workspace change CI workflows, which run with the repository's secrets.";

/** Levels that get the caution style and CI_LEVEL_WARNING. */
export function isCautionLevel(level: GithubAccessLevel): boolean {
  return level === 'write-ci';
}

export const POLICIES: ReadonlyArray<{ value: GithubRequestPolicy; label: string }> = [
  { value: 'ask', label: 'Ask me' },
  { value: 'deny', label: 'Deny' },
  { value: 'allow-read', label: 'Allow read' }
];

export const ALLOW_READ_HINT = "Read for repos no rule names. Never for a repo a rule's Public or Private toggle leaves out.";

export const DEFAULT_LEVEL: GithubAccessLevel = DEFAULT_GITHUB_ACCESS_LEVEL;

export function levelLabel(level: GithubAccessLevel): string {
  return LEVELS.find((l) => l.value === level)?.label ?? level;
}

/** Lowercased pattern from typed text or a github.com URL, or null. */
export function normalizePattern(input: string): string | null {
  const s = input
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\/+$/, '');
  return parseGithubPattern(s);
}

/** Why `input` can't be added as a rule, or null. */
export function patternError(input: string, rules: readonly GithubRule[]): string | null {
  if (input.trim() === '') return 'Enter owner/repo, owner/* or owner/prefix-*.';
  const p = normalizePattern(input);
  if (!p) return `${PATTERN_RULE}.`;
  if (rules.some((r) => r.expiresAt === null && r.pattern === p)) return `${p} already has a rule.`;
  if (rules.length >= MAX_GITHUB_RULES) return `At most ${MAX_GITHUB_RULES} rules.`;
  return null;
}

export interface RuleDraft {
  pattern: string;
  public: boolean;
  private: boolean;
  level: GithubAccessLevel;
}

export const EMPTY_DRAFT: RuleDraft = { pattern: '', public: true, private: true, level: DEFAULT_LEVEL };

/** Appends a permanent rule from the add row. */
export function addRule(rules: readonly GithubRule[], d: RuleDraft): { rules: GithubRule[]; error: string | null } {
  const error = patternError(d.pattern, rules) ?? (!d.public && !d.private ? 'Turn on Public or Private.' : null);
  if (error) return { rules: [...rules], error };
  return { rules: [...rules, { pattern: normalizePattern(d.pattern)!, public: d.public, private: d.private, level: d.level, expiresAt: null }], error: null };
}

export function updateRule(rules: readonly GithubRule[], i: number, patch: Partial<Pick<GithubRule, 'public' | 'private' | 'level'>>): GithubRule[] {
  return rules.map((r, j) => (j === i ? { ...r, ...patch } : r));
}

export function removeRule(rules: readonly GithubRule[], i: number): GithubRule[] {
  return rules.filter((_, j) => j !== i);
}

/** The inline error that blocks Save: a rule with both toggles off. */
export function rulesError(rules: readonly GithubRule[]): string | null {
  const bad = rules.find((r) => !r.public && !r.private);
  return bad ? `Turn on Public or Private for ${bad.pattern}, or remove the rule.` : null;
}

const permanentRules = (rules: readonly GithubRule[]): GithubRule[] => rules.filter((r) => r.expiresAt === null);

/** What the form saves: permanent rules and the policy. Null means no access. */
export function accessFrom(rules: readonly GithubRule[], requests: GithubRequestPolicy): GithubAccess | null {
  const p = permanentRules(rules).map((r) => ({ pattern: r.pattern, public: r.public, private: r.private, level: r.level, expiresAt: null }));
  if (p.length === 0 && requests === 'ask') return null;
  return { rules: p, ...(requests === 'ask' ? {} : { requests }) };
}

const ruleKey = (r: GithubRule): string => `${r.pattern} ${r.public} ${r.private} ${r.level}`;

/** Permanent rules in order and the policy. */
export function sameAccess(a: GithubAccess | null | undefined, b: GithubAccess | null | undefined): boolean {
  const ka = a ? permanentRules(a.rules).map(ruleKey).join('|') + `#${a.requests ?? 'ask'}` : '#ask';
  const kb = b ? permanentRules(b.rules).map(ruleKey).join('|') + `#${b.requests ?? 'ask'}` : '#ask';
  return ka === kb;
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

/** "always", or the time left on a temporary row. */
export function expiresLabel(r: Pick<GithubRule, 'expiresAt'>, now: number): string {
  if (r.expiresAt === null) return 'always';
  const m = Math.max(0, Math.ceil((r.expiresAt - now) / 60_000));
  if (m < 60) return `${m}m left`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m left`;
  return `${Math.floor(h / 24)}d ${h % 24}h left`;
}

export interface CoverCounts {
  total: number;
  public: number;
  private: number;
  internal: number;
}

export function coverCounts(repos: ReadonlyArray<{ visibility: RepoVisibility }>): CoverCounts {
  const c = { total: repos.length, public: 0, private: 0, internal: 0 };
  for (const r of repos) c[r.visibility]++;
  return c;
}

/** "Covers now" parts: each visibility present, struck when the rule's toggles leave it out. */
export function coverParts(c: CoverCounts, t: Pick<GithubRule, 'public' | 'private'>): Array<{ label: string; off: boolean }> {
  return (['public', 'private', 'internal'] as const)
    .filter((v) => c[v] > 0)
    .map((v) => ({ label: `${c[v]} ${v}`, off: !togglesAllow(t, v) }));
}

/** The repo count, `1000+` when the listing was cut off. */
export function coverTotal(c: CoverCounts, truncated: boolean): string {
  return truncated ? `${c.total}+` : String(c.total);
}

export function checkedLine(checkedAt: number, now: number): string {
  const m = Math.max(0, Math.floor((now - checkedAt) / 60_000));
  return `Checked ${m < 1 ? 'just now' : `${m} min ago`} · refreshes every 10 min`;
}

/** How long the popup's Allow and Deny stay disabled after a request (or its level) appears. */
export const ANSWER_ARM_MS = 800;

/** The popup's footer countdown, m:ss. */
export function timeoutLine(timeoutAt: number, now: number): string {
  const s = Math.max(0, Math.ceil((timeoutAt - now) / 1000));
  return `The command times out in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function allowLabel(d: GithubGrantDuration): string {
  return d === 'forever' ? 'Allow forever' : `Allow for ${GITHUB_GRANT_DURATIONS.find((x) => x.value === d)?.label ?? d}`;
}

export function scopeLabel(t: Pick<GithubRule, 'public' | 'private'>, owner: string): string {
  if (t.public && t.private) return `every ${owner} repo you can access`;
  return t.public ? `public ${owner} repos only` : `private and internal ${owner} repos only`;
}

/** The rail's usage row, or null until it has loaded for `workspaceId`. */
export function railAccess(
  loaded: { workspaceId: string; view: GithubWorkspaceAccessView | null } | null,
  workspaceId: string
): GithubWorkspaceAccessView | null {
  return loaded?.workspaceId === workspaceId ? loaded.view : null;
}

type AccessWorkspace = { kind: string; githubAccess?: GithubAccess | null };

export function hasGithubAccess(w: AccessWorkspace | null | undefined, now = Date.now()): boolean {
  return !!w && w.kind === 'container' && liveRules(w.githubAccess, now).length > 0;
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
