import { describe, expect, it } from 'vitest';
import {
  effectiveLevel,
  githubLevelRank,
  githubPatternMatches,
  matchRule,
  needsVisibility,
  parseGithubPattern,
  sanitizeGithubAccess,
  validateGithubRule,
  toggleExcluded,
  validateGithubAccess,
  visibilityMismatch,
  type GithubAccess,
  type GithubRule
} from './githubTokenTypes';

const rule = (pattern: string, o: Partial<GithubRule> = {}): GithubRule => ({ pattern, public: true, private: true, level: 'write', expiresAt: null, ...o });

describe('parseGithubPattern', () => {
  it('accepts exact repos, owner/* and owner/prefix-*, lowercased', () => {
    expect(parseGithubPattern('Acme/API')).toBe('acme/api');
    expect(parseGithubPattern('acme/api.git')).toBe('acme/api');
    expect(parseGithubPattern('SumerSports/*')).toBe('sumersports/*');
    expect(parseGithubPattern('acme/svc-*')).toBe('acme/svc-*');
    expect(parseGithubPattern('acme/svc*')).toBe('acme/svc*');
    expect(parseGithubPattern(' acme/x_y.z* ')).toBe('acme/x_y.z*');
  });

  it('rejects * anywhere but the whole name or its end, and any * in the owner', () => {
    for (const bad of ['*/api', 'ac*/api', '*', 'acme/', 'acme/*api', 'acme/a*b', 'acme/**', 'acme/svc-**', 'acme/*.git', 'acme', 'a/b/c', 'acme/svc-*.git', '', 'acme/.', 'acme/..', '-acme/x']) {
      expect(parseGithubPattern(bad), bad).toBeNull();
    }
    expect(parseGithubPattern(42)).toBeNull();
  });
});

describe('githubPatternMatches', () => {
  it('matches exact, owner/* and prefixes, case-insensitively', () => {
    expect(githubPatternMatches('acme/api', 'acme/api')).toBe(true);
    expect(githubPatternMatches('acme/api', 'Acme/Api')).toBe(true);
    expect(githubPatternMatches('acme/api', 'acme/api2')).toBe(false);
    expect(githubPatternMatches('acme/*', 'acme/anything')).toBe(true);
    expect(githubPatternMatches('acme/*', 'ACME/Thing')).toBe(true);
    expect(githubPatternMatches('acme/*', 'acmeco/thing')).toBe(false);
    expect(githubPatternMatches('acme/svc-*', 'acme/svc-a')).toBe(true);
    expect(githubPatternMatches('acme/svc-*', 'acme/SVC-b')).toBe(true);
    expect(githubPatternMatches('acme/svc-*', 'acme/svc')).toBe(false);
    expect(githubPatternMatches('acme/svc-*', 'other/svc-a')).toBe(false);
  });

  it('never matches through a malformed pattern or repo', () => {
    expect(githubPatternMatches('acme/a*b', 'acme/axb')).toBe(false);
    expect(githubPatternMatches('*/*', 'acme/api')).toBe(false);
    expect(githubPatternMatches('acme/*', 'acme/a/b')).toBe(false);
  });
});

describe('matchRule: first match wins, per-rule level, visibility toggles', () => {
  const access: GithubAccess = {
    rules: [rule('sumersports/payroll-*', { level: 'read' }), rule('sumersports/*', { level: 'write' }), rule('imioimi/*', { private: false, level: 'write-prs' }), rule('imioimi/notes', { level: 'read' })]
  };

  it('uses the first matching rule and its level', () => {
    expect(effectiveLevel(access, 'sumersports/payroll-api', 0)).toBe('read');
    expect(effectiveLevel(access, 'SumerSports/hubspoke', 0)).toBe('write');
    expect(effectiveLevel(access, 'other/x', 0)).toBeNull();
  });

  it('skips a rule whose toggle leaves the visibility out, and falls through to later rules', () => {
    expect(effectiveLevel(access, 'imioimi/claude-fleet', 0, 'public')).toBe('write-prs');
    expect(effectiveLevel(access, 'imioimi/finances', 0, 'private')).toBeNull();
    expect(effectiveLevel(access, 'imioimi/notes', 0, 'private')).toBe('read');
    expect(effectiveLevel(access, 'imioimi/x', 0, 'internal')).toBeNull();
    expect(effectiveLevel({ rules: [rule('o/*', { public: false })] }, 'o/x', 0, 'internal')).toBe('write');
  });

  it('needs the visibility only when a one-toggle rule matches before a both-on rule', () => {
    expect(needsVisibility(access, 'imioimi/x', 0)).toBe(true);
    expect(needsVisibility(access, 'sumersports/x', 0)).toBe(false);
    expect(matchRule(access, 'imioimi/x', 0, null)).toBe('unknown');
    expect(effectiveLevel(access, 'imioimi/x', 0, null)).toBeNull();
  });

  it('ignores expired rules', () => {
    const a: GithubAccess = { rules: [rule('t/x', { level: 'write-prs', expiresAt: 10, id: 'g' }), rule('t/*', { level: 'read' })] };
    expect(effectiveLevel(a, 't/x', 9)).toBe('write-prs');
    expect(effectiveLevel(a, 't/x', 10)).toBe('read');
  });

  it('allow-read covers only what no rule matches', () => {
    expect(effectiveLevel({ rules: [], requests: 'allow-read' }, 'z/z', 0)).toBe('read');
    expect(effectiveLevel({ rules: [rule('z/z', { level: 'write' })], requests: 'allow-read' }, 'z/z', 0)).toBe('write');
    expect(effectiveLevel({ rules: [rule('a/b')], requests: 'deny' }, 'z/z', 0)).toBeNull();
    expect(effectiveLevel(undefined, 'z/z', 0)).toBeNull();
  });

  it('a toggle exclusion beats allow-read: a rule naming the repo with its visibility off gives nothing', () => {
    const a: GithubAccess = { rules: [rule('imioimi/*', { private: false })], requests: 'allow-read' };
    expect(effectiveLevel(a, 'imioimi/secret', 0, 'private')).toBeNull();
    expect(effectiveLevel(a, 'imioimi/corp', 0, 'internal')).toBeNull();
    expect(effectiveLevel(a, 'imioimi/secret', 0, null)).toBeNull();
    expect(toggleExcluded(a, 'imioimi/secret', 0, 'private')).toBe(true);
    expect(toggleExcluded(a, 'imioimi/secret', 0, null)).toBe(true);
    expect(effectiveLevel(a, 'imioimi/fleet', 0, 'public')).toBe('write');
    expect(toggleExcluded(a, 'imioimi/fleet', 0, 'public')).toBe(false);
    expect(effectiveLevel(a, 'other/repo', 0, 'private')).toBe('read');
    expect(toggleExcluded(a, 'other/repo', 0, 'private')).toBe(false);
    const expired: GithubAccess = { rules: [rule('imioimi/*', { private: false, expiresAt: 5 })], requests: 'allow-read' };
    expect(effectiveLevel(expired, 'imioimi/secret', 10, 'private')).toBe('read');
  });

  it('names the rule whose toggle left a repo out', () => {
    expect(visibilityMismatch(access, 'imioimi/finances', 0, 'private')?.pattern).toBe('imioimi/*');
    expect(visibilityMismatch(access, 'imioimi/notes', 0, 'private')).toBeNull();
    expect(visibilityMismatch(access, 'other/x', 0, 'private')).toBeNull();
    expect(visibilityMismatch(access, 'imioimi/finances', 0, null)).toBeNull();
  });
});

describe('validateGithubAccess', () => {
  it('lowercases patterns and keeps order', () => {
    expect(validateGithubAccess({ rules: [rule('Acme/*', { level: 'read' }), rule('O/R', { private: false })] })).toEqual({
      rules: [rule('acme/*', { level: 'read' }), rule('o/r', { private: false })]
    });
  });

  it('refuses a rule with both toggles off, a bad pattern or level', () => {
    expect(() => validateGithubAccess({ rules: [rule('o/*', { public: false, private: false })] })).toThrow('Turn on Public or Private for o/*');
    expect(() => validateGithubAccess({ rules: [rule('*/api')] })).toThrow(/owner\/\*/);
    expect(() => validateGithubAccess({ rules: [rule('acme/a*b')] })).toThrow(/owner\/\*/);
    expect(() => validateGithubAccess({ rules: [{ ...rule('o/r'), level: 'admin' }] })).toThrow(/level/);
    expect(() => validateGithubAccess({ rules: [{ ...rule('o/r'), public: 'yes' }] })).toThrow(/on or off/);
  });

  it('allows no rules only with a non-default request policy', () => {
    expect(validateGithubAccess({ rules: [], requests: 'deny' })).toEqual({ rules: [], requests: 'deny' });
    expect(() => validateGithubAccess({ rules: [] })).toThrow(/Add a rule/);
    expect(() => validateGithubAccess({ rules: [], requests: 'ask' })).toThrow(/Add a rule/);
    expect(() => validateGithubAccess({ rules: [rule('a/b')], requests: 'sometimes' })).toThrow(/ask, deny or allow-read/);
  });

  it('drops the default policy so unchanged manifests stay byte-identical', () => {
    expect(validateGithubAccess({ rules: [rule('a/b')], requests: 'ask' })).toEqual({ rules: [rule('a/b')] });
  });

  it('keeps a temporary row’s id, grant time and login', () => {
    const t = rule('x/y', { expiresAt: 5, id: 'g1', grantedAt: 1, login: 'octocat' });
    expect(validateGithubAccess({ rules: [t] }).rules[0]).toEqual(t);
  });
});

describe('sanitizeGithubAccess migration', () => {
  it('reads the { repositories, level } shape: strings are both toggles on, the level goes to every rule', () => {
    expect(sanitizeGithubAccess({ repositories: ['Acme/api', 'acme/*'], level: 'write-prs' })).toEqual({
      rules: [rule('acme/api', { level: 'write-prs' }), rule('acme/*', { level: 'write-prs' })]
    });
  });

  it('maps { pattern, visibility } entries to toggles and keeps the policy', () => {
    expect(sanitizeGithubAccess({ repositories: [{ pattern: 'a/*', visibility: 'public' }, { pattern: 'b/*', visibility: 'private' }, { pattern: 'c/*' }], level: 'read', requests: 'deny' })).toEqual({
      rules: [rule('a/*', { private: false, level: 'read' }), rule('b/*', { public: false, level: 'read' }), rule('c/*', { level: 'read' })],
      requests: 'deny'
    });
  });

  it('reads anything invalid as no access', () => {
    expect(sanitizeGithubAccess({ repositories: ['a*/b'], level: 'write' })).toBeUndefined();
    expect(sanitizeGithubAccess({ rules: [rule('o/*', { public: false, private: false })] })).toBeUndefined();
    expect(sanitizeGithubAccess('x')).toBeUndefined();
  });

  it('keeps write-ci and drops unknown levels', () => {
    const a: GithubAccess = { rules: [rule('a/b', { level: 'write-ci' })] };
    expect(sanitizeGithubAccess(a)).toEqual(a);
    expect(sanitizeGithubAccess({ rules: [rule('a/b', { level: 'admin' as never })] })).toBeUndefined();
    expect(sanitizeGithubAccess({ repositories: ['a/b'], level: 'write-ci' })).toEqual({ rules: [rule('a/b', { level: 'write-ci' })] });
    expect(sanitizeGithubAccess({ repositories: ['a/b'], level: 'admin' })).toEqual({ rules: [rule('a/b', { level: 'write' })] });
    expect(() => validateGithubRule({ ...rule('a/b'), level: 'ci' })).toThrow('GitHub access level must be read, write, write-prs or write-ci');
  });

  it('passes the current shape through', () => {
    const a: GithubAccess = { rules: [rule('a/b', { private: false })], requests: 'allow-read' };
    expect(sanitizeGithubAccess(a)).toEqual(a);
  });
});

describe('githubLevelRank', () => {
  it('orders read < write < write-prs < write-ci', () => {
    expect((['write-ci', 'read', 'write-prs', 'write'] as const).slice().sort((x, y) => githubLevelRank(x) - githubLevelRank(y))).toEqual(['read', 'write', 'write-prs', 'write-ci']);
  });
});
