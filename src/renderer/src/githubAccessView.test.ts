import { describe, expect, it } from 'vitest';
import {
  accessFrom,
  addRepo,
  actingAsLine,
  clientIdKindNotice,
  clientSecretDraftError,
  clientSecretLine,
  formGithubAccess,
  hasGithubAccess,
  lastUsedLine,
  levelLabel,
  normalizeRepo,
  outstandingLine,
  railAccess,
  readinessBlock,
  removeRepo,
  repoError,
  sameAccess,
  tokensLine
} from './githubAccessView';

const M = 60_000;

describe('repository list', () => {
  it('normalizes typed text, URLs and .git paths to lowercase owner/repo', () => {
    expect(normalizeRepo(' Octo-Org/API ')).toBe('octo-org/api');
    expect(normalizeRepo('https://github.com/octo/api.git')).toBe('octo/api');
    expect(normalizeRepo('github.com/octo/api/')).toBe('octo/api');
    expect(normalizeRepo('git@github.com:octo/api.git')).toBe('octo/api');
    expect(normalizeRepo('octo')).toBeNull();
    expect(normalizeRepo('octo/api/extra')).toBeNull();
  });

  it('refuses empty, wildcards, bad names, duplicates and the 101st repo', () => {
    expect(repoError('', [])).toMatch(/owner\/repo/);
    expect(repoError('octo/*', [])).toMatch(/Wildcards/);
    expect(repoError('-octo/api', [])).toMatch(/owner\/repo/);
    expect(repoError('octo/..', [])).toMatch(/owner\/repo/);
    expect(repoError('Octo/API', ['octo/api'])).toBe('octo/api is already in the list.');
    const full = Array.from({ length: 100 }, (_, i) => `o/r${i}`);
    expect(repoError('o/new', full)).toMatch(/At most 100/);
    expect(repoError('o/new', full.slice(1))).toBeNull();
  });

  it('adds normalized, keeps the list on error, and removes', () => {
    expect(addRepo(['a/b'], 'C/D.git')).toEqual({ list: ['a/b', 'c/d'], error: null });
    const bad = addRepo(['a/b'], 'nope');
    expect(bad.list).toEqual(['a/b']);
    expect(bad.error).not.toBeNull();
    expect(removeRepo(['a/b', 'c/d'], 'a/b')).toEqual(['c/d']);
  });
});

describe('form diffing', () => {
  const a = { repositories: ['o/a'], level: 'write' as const };

  it('no repositories means no access', () => {
    expect(accessFrom([], 'read')).toBeNull();
    expect(accessFrom(['o/a'], 'write')).toEqual(a);
  });

  it('compares repositories in order and the level', () => {
    expect(sameAccess(null, undefined)).toBe(true);
    expect(sameAccess(a, null)).toBe(false);
    expect(sameAccess(a, { ...a })).toBe(true);
    expect(sameAccess(a, { ...a, level: 'read' })).toBe(false);
    expect(sameAccess(a, { ...a, repositories: ['o/a', 'o/b'] })).toBe(false);
  });

  it('create sends only set access; edit sends only a change (null clears)', () => {
    expect(formGithubAccess('create', null, null)).toBeUndefined();
    expect(formGithubAccess('create', null, a)).toEqual(a);
    expect(formGithubAccess('edit', a, { ...a })).toBeUndefined();
    expect(formGithubAccess('edit', a, null)).toBeNull();
    expect(formGithubAccess('edit', null, a)).toEqual(a);
    expect(formGithubAccess('edit', a, { ...a, level: 'write-prs' })).toEqual({ ...a, level: 'write-prs' });
  });
});

describe('rail', () => {
  const view = { repositories: ['o/a'], level: 'read' as const, issuedLastHour: 2, lastUsedAt: null, outstanding: 0 };

  it('shows rows only once loaded for this workspace', () => {
    expect(railAccess(null, 'w1')).toBeNull();
    expect(railAccess({ workspaceId: 'w2', view }, 'w1')).toBeNull();
    expect(railAccess({ workspaceId: 'w1', view }, 'w1')).toBe(view);
  });

  it('is visible for containers with ≥1 repository', () => {
    expect(hasGithubAccess({ kind: 'container', githubAccess: { repositories: ['o/a'], level: 'read' } })).toBe(true);
    expect(hasGithubAccess({ kind: 'container', githubAccess: { repositories: [], level: 'read' } })).toBe(false);
    expect(hasGithubAccess({ kind: 'container' })).toBe(false);
    expect(hasGithubAccess({ kind: 'local', githubAccess: { repositories: ['o/a'], level: 'read' } })).toBe(false);
    expect(hasGithubAccess(null)).toBe(false);
  });

  it('labels', () => {
    expect(levelLabel('write-prs')).toBe('Write + PRs & issues');
    expect(tokensLine(1)).toBe('1 token in the last hour');
    expect(tokensLine(0)).toBe('0 tokens in the last hour');
    const now = 10 * 24 * 60 * M;
    expect(lastUsedLine(null, now)).toBe('not used yet');
    expect(lastUsedLine(now - 10_000, now)).toBe('last used just now');
    expect(lastUsedLine(now - 5 * M, now)).toBe('last used 5m ago');
    expect(lastUsedLine(now - 3 * 60 * M, now)).toBe('last used 3h ago');
    expect(lastUsedLine(now - 2 * 24 * 60 * M, now)).toBe('last used 2d ago');
    expect(outstandingLine(0)).toBeNull();
    expect(outstandingLine(3)).toBe('3 in use');
    expect(actingAsLine(null)).toBeNull();
    expect(actingAsLine({ ok: true, reason: 'ready', login: 'octocat', message: null })).toBe('as @octocat');
    expect(actingAsLine({ ok: false, reason: 'no-secret', login: 'octocat', message: 'x' })).toBeNull();
    expect(readinessBlock(null)).toBeNull();
    expect(readinessBlock({ ok: true, reason: 'ready', login: 'octocat', message: null })).toBeNull();
    expect(readinessBlock({ ok: false, reason: 'signed-out', login: null, message: 'Sign in.' })).toBe('Sign in.');
  });
});

describe('Settings → Account client ID and secret', () => {
  it('flags a client ID that is not a GitHub App', () => {
    expect(clientIdKindNotice(null)).toBeNull();
    expect(clientIdKindNotice('Iv23liAAZlpUnK5QwwCB')).toBeNull();
    expect(clientIdKindNotice('Ov23liXYZ')).toMatch(/OAuth App.*Iv…/);
    expect(clientIdKindNotice('0123456789abcdef0123')).toMatch(/OAuth App/);
    expect(clientIdKindNotice('something-else')).toMatch(/not a GitHub App's/);
  });

  it('checks the secret draft', () => {
    expect(clientSecretDraftError('')).toBeNull();
    expect(clientSecretDraftError('0123456789abcdef0123456789abcdef01234567')).toBeNull();
    expect(clientSecretDraftError('short')).toMatch(/client secret/);
    expect(clientSecretDraftError('has spaces 0123456789abcdef')).toMatch(/client secret/);
  });

  it('says saved, never what', () => {
    expect(clientSecretLine(null)).toBeNull();
    expect(clientSecretLine({ saved: false, forCurrentClientId: false })).toBeNull();
    expect(clientSecretLine({ saved: true, forCurrentClientId: true })).toBe('Saved');
    expect(clientSecretLine({ saved: true, forCurrentClientId: false })).toMatch(/different client ID/);
  });
});
