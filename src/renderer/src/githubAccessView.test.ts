import { describe, expect, it } from 'vitest';
import {
  accessFrom,
  addRule,
  actingAsLine,
  allowLabel,
  checkedLine,
  clientIdKindNotice,
  clientSecretDraftError,
  clientSecretLine,
  coverCounts,
  coverParts,
  coverTotal,
  EMPTY_DRAFT,
  expiresLabel,
  formGithubAccess,
  hasGithubAccess,
  isCautionLevel,
  LEVELS,
  lastUsedLine,
  levelLabel,
  normalizePattern,
  outstandingLine,
  patternError,
  railAccess,
  readinessBlock,
  removeRule,
  rulesError,
  sameAccess,
  scopeLabel,
  timeoutLine,
  tokensLine,
  updateRule
} from './githubAccessView';
import type { GithubRule } from '../../preload/githubTokenTypes';

const M = 60_000;
const rule = (pattern: string, o: Partial<GithubRule> = {}): GithubRule => ({ pattern, public: true, private: true, level: 'write', expiresAt: null, ...o });

describe('rules table', () => {
  it('normalizes typed text, URLs and wildcards to lowercase patterns', () => {
    expect(normalizePattern(' Octo-Org/API ')).toBe('octo-org/api');
    expect(normalizePattern('https://github.com/octo/api.git')).toBe('octo/api');
    expect(normalizePattern('github.com/octo/api/')).toBe('octo/api');
    expect(normalizePattern('git@github.com:octo/api.git')).toBe('octo/api');
    expect(normalizePattern('SumerSports/*')).toBe('sumersports/*');
    expect(normalizePattern('octo/infra-*')).toBe('octo/infra-*');
    expect(normalizePattern('octo')).toBeNull();
    expect(normalizePattern('*/api')).toBeNull();
  });

  it('refuses empty, bad patterns, a duplicate permanent pattern and the 101st rule', () => {
    expect(patternError('', [])).toMatch(/owner\/repo/);
    expect(patternError('oc*/api', [])).toMatch(/never in the owner/);
    expect(patternError('octo/a*b', [])).toMatch(/only at the end/);
    expect(patternError('Octo/API', [rule('octo/api')])).toBe('octo/api already has a rule.');
    expect(patternError('octo/api', [rule('octo/api', { expiresAt: 5, id: 'g' })])).toBeNull();
    const full = Array.from({ length: 100 }, (_, i) => rule(`o/r${i}`));
    expect(patternError('o/new', full)).toMatch(/At most 100/);
  });

  it('adds with toggles and level, refuses both toggles off, updates and removes', () => {
    expect(addRule([rule('a/b')], { pattern: 'C/*', public: true, private: false, level: 'read' })).toEqual({
      rules: [rule('a/b'), rule('c/*', { private: false, level: 'read' })],
      error: null
    });
    expect(addRule([], { ...EMPTY_DRAFT, pattern: 'c/d', public: false, private: false }).error).toBe('Turn on Public or Private.');
    expect(updateRule([rule('a/b'), rule('c/d')], 1, { private: false, level: 'read' })).toEqual([rule('a/b'), rule('c/d', { private: false, level: 'read' })]);
    expect(removeRule([rule('a/b'), rule('c/d')], 0)).toEqual([rule('c/d')]);
  });

  it('blocks Save on a rule with both toggles off', () => {
    expect(rulesError([rule('a/*')])).toBeNull();
    expect(rulesError([rule('a/*'), rule('b/*', { public: false, private: false })])).toBe('Turn on Public or Private for b/*, or remove the rule.');
  });

  it('labels expiry and coverage', () => {
    const now = 1_000_000;
    expect(expiresLabel(rule('a/b'), now)).toBe('always');
    expect(expiresLabel(rule('a/b', { expiresAt: now + 41 * M - 1 }), now)).toBe('41m left');
    expect(expiresLabel(rule('a/b', { expiresAt: now + 125 * M }), now)).toBe('2h 5m left');
    expect(expiresLabel(rule('a/b', { expiresAt: now + 26 * 60 * M }), now)).toBe('1d 2h left');
    const c = coverCounts([{ visibility: 'public' }, { visibility: 'private' }, { visibility: 'private' }, { visibility: 'internal' }]);
    expect(c).toEqual({ total: 4, public: 1, private: 2, internal: 1 });
    expect(coverParts(c, { public: true, private: false })).toEqual([
      { label: '1 public', off: false },
      { label: '2 private', off: true },
      { label: '1 internal', off: true }
    ]);
    expect(coverParts(coverCounts([{ visibility: 'public' }]), { public: true, private: true })).toEqual([{ label: '1 public', off: false }]);
    expect(coverTotal(c, false)).toBe('4');
    expect(coverTotal({ ...c, total: 1000 }, true)).toBe('1000+');
    expect(checkedLine(now - 2 * M, now)).toBe('Checked 2 min ago · refreshes every 10 min');
    expect(checkedLine(now, now)).toBe('Checked just now · refreshes every 10 min');
  });
});

describe('access request popup', () => {
  it('labels the countdown, the Allow button and the owner scope', () => {
    expect(timeoutLine(271_000, 0)).toBe('The command times out in 4:31');
    expect(timeoutLine(0, 5)).toBe('The command times out in 0:00');
    expect(allowLabel('1h')).toBe('Allow for 1 hour');
    expect(allowLabel('forever')).toBe('Allow forever');
    expect(scopeLabel({ public: true, private: true }, 'SumerSports')).toBe('every SumerSports repo you can access');
    expect(scopeLabel({ public: false, private: true }, 'ImIOImI')).toBe('private and internal ImIOImI repos only');
  });
});

describe('form diffing', () => {
  const a = { rules: [rule('o/a')] };

  it('saves permanent rules and the policy only; none with Ask me means no access', () => {
    expect(accessFrom([], 'ask')).toBeNull();
    expect(accessFrom([], 'deny')).toEqual({ rules: [], requests: 'deny' });
    expect(accessFrom([rule('t/x', { expiresAt: 5, id: 'g' }), rule('o/a', { login: 'x' } as Partial<GithubRule>)], 'ask')).toEqual(a);
  });

  it('compares permanent rules in order, toggles, levels and the policy', () => {
    expect(sameAccess(null, undefined)).toBe(true);
    expect(sameAccess(a, null)).toBe(false);
    expect(sameAccess(a, { rules: [rule('t/x', { expiresAt: 5 }), rule('o/a')] })).toBe(true);
    expect(sameAccess(a, { rules: [rule('o/a', { level: 'read' })] })).toBe(false);
    expect(sameAccess(a, { rules: [rule('o/a', { private: false })] })).toBe(false);
    expect(sameAccess(a, { ...a, requests: 'deny' })).toBe(false);
    expect(sameAccess(a, { ...a, requests: 'ask' })).toBe(true);
  });

  it('create sends only set access; edit sends only a change (null clears)', () => {
    expect(formGithubAccess('create', null, null)).toBeUndefined();
    expect(formGithubAccess('create', null, a)).toEqual(a);
    expect(formGithubAccess('edit', a, { ...a })).toBeUndefined();
    expect(formGithubAccess('edit', a, null)).toBeNull();
    expect(formGithubAccess('edit', null, a)).toEqual(a);
  });
});

describe('rail', () => {
  const view = { rules: [rule('o/a', { level: 'read' })], requests: 'ask' as const, issuedLastHour: 2, lastUsedAt: null, outstanding: 0 };

  it('shows rows only once loaded for this workspace', () => {
    expect(railAccess(null, 'w1')).toBeNull();
    expect(railAccess({ workspaceId: 'w2', view }, 'w1')).toBeNull();
    expect(railAccess({ workspaceId: 'w1', view }, 'w1')).toBe(view);
  });

  it('is visible for containers with ≥1 live rule', () => {
    expect(hasGithubAccess({ kind: 'container', githubAccess: { rules: [rule('o/a')] } }, 0)).toBe(true);
    expect(hasGithubAccess({ kind: 'container', githubAccess: { rules: [rule('o/a', { expiresAt: 5, id: 'g' })] } }, 5)).toBe(false);
    expect(hasGithubAccess({ kind: 'container', githubAccess: { rules: [], requests: 'deny' } }, 0)).toBe(false);
    expect(hasGithubAccess({ kind: 'container' })).toBe(false);
    expect(hasGithubAccess({ kind: 'local', githubAccess: { rules: [rule('o/a')] } })).toBe(false);
    expect(hasGithubAccess(null)).toBe(false);
  });

  it('labels', () => {
    expect(levelLabel('write-prs')).toBe('Write + PRs');
    expect(levelLabel('write-ci')).toBe('Write + PRs + CI');
    expect(LEVELS.map((l) => l.value)).toEqual(['read', 'write', 'write-prs', 'write-ci']);
    expect(LEVELS.filter((l) => isCautionLevel(l.value)).map((l) => l.value)).toEqual(['write-ci']);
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
