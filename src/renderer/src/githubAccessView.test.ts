import { describe, expect, it } from 'vitest';
import {
  accessFrom,
  addRepo,
  appDraftDirty,
  appDraftError,
  formGithubAccess,
  hasGithubAccess,
  lastUsedLine,
  levelLabel,
  looksLikePem,
  normalizeRepo,
  outstandingLine,
  railAccess,
  railAppState,
  removeRepo,
  repoError,
  sameAccess,
  tokensLine
} from './githubAccessView';

const M = 60_000;
const PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\n';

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
    expect(railAppState(null)).toBeNull();
    expect(railAppState({ configured: false })).toEqual({ text: 'not set up', ok: false });
  });
});

describe('GitHub App settings draft', () => {
  it('recognizes PEM private keys', () => {
    expect(looksLikePem(PEM)).toBe(true);
    expect(looksLikePem(PEM.replace(/RSA /g, ''))).toBe(true);
    expect(looksLikePem('ghp_abc')).toBe(false);
    expect(looksLikePem('-----BEGIN PUBLIC KEY-----\nx\n-----END PUBLIC KEY-----')).toBe(false);
  });

  it('needs a numeric App ID, and a key the first time', () => {
    expect(appDraftError('abc', PEM, false)).toMatch(/App ID/);
    expect(appDraftError('0123', PEM, false)).toMatch(/App ID/);
    expect(appDraftError('123', '', false)).toMatch(/private key/);
    expect(appDraftError('123', '', true)).toBeNull();
    expect(appDraftError('123', 'nope', true)).toMatch(/PEM/);
    expect(appDraftError(' 123 ', PEM, false)).toBeNull();
  });

  it('is dirty on a new App ID or any key', () => {
    expect(appDraftDirty('123', '', '123')).toBe(false);
    expect(appDraftDirty('124', '', '123')).toBe(true);
    expect(appDraftDirty('123', PEM, '123')).toBe(true);
    expect(appDraftDirty('1', '', null)).toBe(true);
  });
});
