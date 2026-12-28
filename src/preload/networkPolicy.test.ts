import { describe, expect, it } from 'vitest';
import { DEFAULT_NETWORK, isValidNetworkPattern, modelEndpointPattern, normalizeNetwork, validateNetwork } from './networkPolicy';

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
      workspace: { internet: 'allow', local: 'deny', tls: 'allow-plain', tlsExempt: [] },
      containers: { internet: 'ask', local: 'deny', tls: 'allow-plain', tlsExempt: [] },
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
    expect(n.workspace).toEqual({ internet: 'ask', local: 'deny', tls: 'allow-plain', tlsExempt: [] });
    expect(n.containers).toEqual({ internet: 'deny', local: 'ask', tls: 'allow-plain', tlsExempt: [] });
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

describe('Require TLS fields (D284, D290)', () => {
  it('normalizes tls and tlsExempt: lowercases, dedupes, drops bad entries, caps at 50', () => {
    const n = normalizeNetwork({
      workspace: { tls: 'require', tlsExempt: [{ pattern: 'Deb.Debian.org:80', note: ' apt ', addedBy: 'troy', addedAt: 5 }, { pattern: 'deb.debian.org:80', addedAt: 6 }, { pattern: 'bad pattern' }, 'x'] },
      containers: { tls: 'bogus', tlsExempt: Array.from({ length: 60 }, (_, i) => ({ pattern: `h${i}.example:80`, addedAt: 1 })) }
    });
    expect(n.workspace.tls).toBe('require');
    expect(n.workspace.tlsExempt).toEqual([{ pattern: 'deb.debian.org:80', note: 'apt', addedBy: 'troy', addedAt: 5 }]);
    expect(n.containers.tls).toBe('allow-plain');
    expect(n.containers.tlsExempt).toHaveLength(50);
  });

  it('validateNetwork rejects a bad tls value, bad or duplicate exemptions, and more than 50', () => {
    expect(() => validateNetwork({ workspace: { tls: 'strict' } })).toThrow('Invalid TLS setting for this workspace: strict');
    expect(() => validateNetwork({ containers: { tlsExempt: [{ pattern: 'http://x' }] } })).toThrow('Invalid exemption pattern: http://x');
    expect(() => validateNetwork({ containers: { tlsExempt: [{ pattern: 'a.com:80' }, { pattern: 'A.com:80' }] } })).toThrow('a.com:80 is already exempt for containers it launches.');
    expect(() => validateNetwork({ workspace: { tlsExempt: Array.from({ length: 51 }, (_, i) => ({ pattern: `h${i}.example:80` })) } })).toThrow('At most 50');
    expect(() => validateNetwork({ workspace: { tlsExempt: 'x' } })).toThrow('Invalid plain HTTP exemptions');
    expect(validateNetwork({ workspace: { tls: 'require', tlsExempt: [{ pattern: '10.0.20.0/24:80' }] } }).workspace.tlsExempt).toEqual([{ pattern: '10.0.20.0/24:80', addedAt: 0 }]);
  });

  it('maps a model endpoint URL to the host:port a container dials', () => {
    expect(modelEndpointPattern('http://10.0.20.10:11434/v1')).toBe('10.0.20.10:11434');
    expect(modelEndpointPattern('http://localhost:8099')).toBe('host.docker.internal:8099');
    expect(modelEndpointPattern('https://api.example.com')).toBe('api.example.com:443');
    expect(modelEndpointPattern('not a url')).toBeNull();
    expect(modelEndpointPattern(undefined)).toBeNull();
  });
});
