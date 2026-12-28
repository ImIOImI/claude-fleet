import { describe, expect, it } from 'vitest';
import { DEFAULT_NETWORK, isValidNetworkPattern, normalizeNetwork, validateNetwork } from './networkPolicy';

describe('network patterns', () => {
  it('accepts the contract grammar', () => {
    for (const p of ['pypi.org:443', 'pypi.org', '*.github.com', '*.github.com:443', '10.0.20.0/24', '10.0.20.10:11434', '10.0.0.0/8:5432', 'host.docker.internal:11434', 'PyPI.org:443']) {
      expect(isValidNetworkPattern(p), p).toBe(true);
    }
  });

  it('rejects malformed patterns', () => {
    for (const p of ['', 'pypi.org:0', 'pypi.org:70000', 'a..b', '*', '*.', '300.1.1.1', '10.0.0.0/33', 'http://x', 'x y', 'foo.*.com', '[::1]:80']) {
      expect(isValidNetworkPattern(p), p).toBe(false);
    }
  });
});

describe('normalizeNetwork', () => {
  it('fills defaults', () => {
    expect(normalizeNetwork(undefined)).toEqual({
      mode: 'filtered',
      workspace: { internet: 'allow', local: 'deny' },
      containers: { internet: 'ask', local: 'deny' },
      allow: []
    });
    expect(normalizeNetwork(null)).toEqual(normalizeNetwork({}));
  });

  it('keeps valid fields, drops invalid ones, lowercases and dedupes patterns', () => {
    const n = normalizeNetwork({
      mode: 'direct',
      workspace: { internet: 'ask', local: 'allow' },
      containers: { internet: 'deny', local: 'ask' },
      allow: [{ pattern: 'PyPI.org:443', subject: 'containers', note: ' wheels ' }, { pattern: 'pypi.org:443', subject: 'containers' }, { pattern: 'bad pattern' }, 'x', { pattern: '10.0.20.10:11434', subject: 'nobody' }]
    });
    expect(n.mode).toBe('direct');
    expect(n.workspace).toEqual({ internet: 'ask', local: 'deny' });
    expect(n.containers).toEqual({ internet: 'deny', local: 'ask' });
    expect(n.allow).toEqual([{ pattern: 'pypi.org:443', subject: 'containers', note: 'wheels' }, { pattern: '10.0.20.10:11434' }]);
  });

  it('never shares the frozen default', () => {
    const n = normalizeNetwork(undefined);
    n.allow.push({ pattern: 'a.com' });
    expect(DEFAULT_NETWORK.allow).toEqual([]);
  });
});

describe('validateNetwork', () => {
  it('throws on an invalid pattern instead of dropping it', () => {
    expect(() => validateNetwork({ allow: [{ pattern: 'nope nope' }] })).toThrow(/Invalid network pattern/);
    expect(validateNetwork({ allow: [{ pattern: 'a.com' }] }).allow).toEqual([{ pattern: 'a.com' }]);
  });
});
