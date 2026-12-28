import { describe, expect, it } from 'vitest';
import {
  HOST_GROUPS,
  WHOLE_INTERNET,
  categoryOf,
  coveredBy,
  grantPatterns,
  hostGroupFor,
  parseDestination,
  patternCovers,
  sanitizeNetworkGrants,
  type NetworkGrant
} from './networkAccess';
import { normalizeNetwork } from './networkPolicy';

describe('parseDestination', () => {
  it('takes host:port and bracketed IPv6, lowercased', () => {
    expect(parseDestination(' PyPI.org:443 ')).toEqual({ host: 'pypi.org', port: 443 });
    expect(parseDestination('10.0.20.10:11434')).toEqual({ host: '10.0.20.10', port: 11434 });
    expect(parseDestination('[fd00::1]:80')).toEqual({ host: 'fd00::1', port: 80 });
  });
  it('refuses missing ports, wildcards, paths and bad ports', () => {
    for (const bad of ['pypi.org', '*.pypi.org:443', 'http://pypi.org:443', 'pypi.org:0', 'pypi.org:70000', 'a b:1', 42]) expect(parseDestination(bad)).toBeNull();
  });
});

describe('categoryOf', () => {
  it('classifies IP literals like gatekeeper and presumes names', () => {
    for (const h of ['10.0.20.10', '192.168.1.1', '172.20.0.1', '100.64.1.1', '169.254.1.1', '127.0.0.1', 'fd00::1', 'localhost', 'host.docker.internal', 'nas.local', 'router'])
      expect(categoryOf(h), h).toBe('local');
    for (const h of ['151.101.0.223', '8.8.8.8', 'pypi.org', '172.32.0.1']) expect(categoryOf(h), h).toBe('internet');
  });
});

describe('patternCovers', () => {
  it('follows the gatekeeper grammar: names cover names, IP/CIDR cover addresses', () => {
    expect(patternCovers('pypi.org:443', 'pypi.org', 443)).toBe(true);
    expect(patternCovers('pypi.org:443', 'pypi.org', 80)).toBe(false);
    expect(patternCovers('pypi.org', 'pypi.org', 80)).toBe(true);
    expect(patternCovers('*.pypi.org', 'files.pypi.org', 443)).toBe(true);
    expect(patternCovers('*.pypi.org', 'pypi.org', 443)).toBe(false);
    expect(patternCovers('10.0.20.0/24', '10.0.20.10', 11434)).toBe(true);
    expect(patternCovers('10.0.20.0/24:22', '10.0.20.10', 11434)).toBe(false);
    expect(patternCovers('10.0.20.10:11434', '10.0.20.10', 11434)).toBe(true);
    expect(patternCovers('10.0.20.0/24', 'nas.local', 80)).toBe(false);
    expect(patternCovers('host.docker.internal:5432', '192.168.65.254', 5432)).toBe(false);
  });
});

describe('host groups', () => {
  it('matches the built-in groups', () => {
    expect(hostGroupFor('pypi.org')?.id).toBe('pypi');
    expect(hostGroupFor('files.pythonhosted.org')?.id).toBe('pypi');
    expect(hostGroupFor('registry.npmjs.org')?.id).toBe('npm');
    expect(hostGroupFor('objects.githubusercontent.com')?.id).toBe('github');
    expect(hostGroupFor('api.anthropic.com')?.id).toBe('anthropic');
    expect(hostGroupFor('registry-1.docker.io')?.id).toBe('docker');
    expect(hostGroupFor('example.com')).toBeNull();
    expect(HOST_GROUPS.map((g) => g.id)).toEqual(['npm', 'pypi', 'github', 'anthropic', 'docker']);
  });
});

describe('grantPatterns', () => {
  const pypi = { host: 'pypi.org', port: 443, addresses: ['151.101.0.223'], category: 'internet' as const, group: hostGroupFor('pypi.org') };
  it('exact host:port, the group, or the whole internet for internet destinations', () => {
    expect(grantPatterns(pypi, 'exact')).toEqual(['pypi.org:443']);
    expect(grantPatterns(pypi, 'group')).toEqual(['pypi.org:443', '*.pypi.org:443', 'files.pythonhosted.org:443']);
    expect(grantPatterns(pypi, 'internet')).toEqual([WHOLE_INTERNET]);
  });
  it('local destinations get address patterns only', () => {
    const local = { host: 'host.docker.internal', port: 5432, addresses: ['192.168.65.254', '8.8.8.8'], category: 'local' as const, group: null };
    expect(grantPatterns(local, 'exact')).toEqual(['192.168.65.254:5432']);
    expect(() => grantPatterns(local, 'internet')).toThrow();
    expect(() => grantPatterns({ ...local, addresses: [] }, 'exact')).toThrow(/No address/);
    expect(grantPatterns({ ...local, host: '10.0.20.10', addresses: [] }, 'exact')).toEqual(['10.0.20.10:5432']);
  });
});

describe('coveredBy', () => {
  const grant = (o: Partial<NetworkGrant>): NetworkGrant => ({ id: 'g', subject: 'containers', patterns: ['a.com:443'], label: 'a', expiresAt: 2000, grantedAt: 0, grantedBy: null, ...o });
  it('policy allow, permanent entries by subject, then the longest live grant', () => {
    const n = normalizeNetwork({ allow: [{ pattern: 'b.com:443', subject: 'workspace' }] });
    expect(coveredBy(n, [], 'workspace', 'x.com', 443, 'internet', 0)).toEqual({ expiresAt: null });
    expect(coveredBy(n, [], 'containers', 'b.com', 443, 'internet', 0)).toBeNull();
    expect(coveredBy(n, [grant({}), grant({ id: 'h', expiresAt: 3000 })], 'containers', 'a.com', 443, 'internet', 1000)).toEqual({ expiresAt: 3000 });
    expect(coveredBy(n, [grant({})], 'containers', 'a.com', 443, 'internet', 2500)).toBeNull();
    expect(coveredBy(n, [grant({ patterns: [WHOLE_INTERNET] })], 'containers', 'z.com', 443, 'internet', 1000)).toEqual({ expiresAt: 2000 });
    expect(coveredBy(n, [grant({ patterns: [WHOLE_INTERNET] })], 'containers', '10.0.0.1', 443, 'local', 1000)).toBeNull();
  });
});

describe('sanitizeNetworkGrants', () => {
  it('keeps well-formed grants only', () => {
    const ok = { id: 'g1', subject: 'workspace', patterns: ['a.com:443', 'bad pattern', WHOLE_INTERNET], label: 'a', expiresAt: 5, grantedAt: 1, grantedBy: 'x' };
    expect(sanitizeNetworkGrants([ok, { ...ok, id: '../x' }, { ...ok, subject: 'nope' }, { ...ok, patterns: [] }, null])).toEqual([{ ...ok, patterns: ['a.com:443', WHOLE_INTERNET] }]);
    expect(sanitizeNetworkGrants('x')).toBeUndefined();
    expect(sanitizeNetworkGrants([])).toBeUndefined();
  });
});
