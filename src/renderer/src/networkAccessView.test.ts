import { describe, expect, it } from 'vitest';
import { allowPatternError, browserPolicyLine, defaultDuration, destinationDetail, scopeOptions, waitsLine } from './networkAccessView';
import { normalizeNetwork } from '../../preload/networkPolicy';
import { hostGroupFor } from '../../preload/networkAccess';

describe('network access popup rules', () => {
  const pypi = { host: 'pypi.org', port: 443, addresses: ['151.101.0.223'], category: 'internet' as const, group: hostGroupFor('pypi.org') };
  const local = { host: '10.0.20.10', port: 11434, addresses: ['10.0.20.10'], category: 'local' as const, group: null };

  it('offers exact, the host group and the whole internet for internet; exact address only for local', () => {
    expect(scopeOptions(pypi).map((o) => [o.value, o.label])).toEqual([
      ['exact', 'pypi.org:443'],
      ['group', 'pypi.org, *.pypi.org, files.pythonhosted.org'],
      ['internet', 'the whole internet']
    ]);
    expect(scopeOptions(local).map((o) => [o.value, o.label, o.hint])).toEqual([['exact', '10.0.20.10:11434', 'this address and port only']]);
  });

  it('defaults to 15 min for local and 1 hour otherwise; shows protocol, addresses and category', () => {
    expect(defaultDuration(local)).toBe('15m');
    expect(defaultDuration(pypi)).toBe('1h');
    expect(destinationDetail(pypi)).toBe('HTTPS · 151.101.0.223 · internet');
    expect(destinationDetail({ ...local, addresses: [] })).toBe('TCP · not resolved yet · your computer or local network');
    expect(waitsLine(125_000, 0)).toBe('The connection waits 2:05 more');
  });

  it('validates allowed-destination patterns', () => {
    expect(allowPatternError('', undefined, [])).toBe('Enter a destination.');
    expect(allowPatternError('http://x', undefined, [])).toMatch(/host:port/);
    expect(allowPatternError('*.pypi.org:443', undefined, [])).toBeNull();
    expect(allowPatternError('10.0.20.0/24', 'containers', [])).toBeNull();
    expect(allowPatternError('10.0.20.0/33', undefined, [])).toMatch(/CIDR/);
    expect(allowPatternError('PyPI.org:443', 'workspace', [{ pattern: 'pypi.org:443', subject: 'workspace' }])).toBe('pypi.org:443 is already allowed.');
  });

  it('names the workspace policy and its allowed destinations for the browser status line', () => {
    const net = normalizeNetwork({ workspace: { internet: 'ask', local: 'deny' }, allow: [{ pattern: 'a.com:443' }, { pattern: 'b.com:443', subject: 'containers' }] });
    const grants = [{ subject: 'workspace' as const, expiresAt: 10 }, { subject: 'workspace' as const, expiresAt: 1 }, { subject: 'containers' as const, expiresAt: 10 }];
    expect(browserPolicyLine(net, grants, 5)).toBe('network policy: internet ask · local deny · 2 allowed destinations');
    expect(browserPolicyLine(normalizeNetwork({}), [], 0)).toBe('network policy: internet allow · local deny · 0 allowed destinations');
    expect(browserPolicyLine(normalizeNetwork({ mode: 'direct' }), [], 0)).toBe('network: direct (not filtered)');
  });
});
