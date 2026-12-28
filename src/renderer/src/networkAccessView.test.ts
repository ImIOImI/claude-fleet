import { describe, expect, it } from 'vitest';
import { allowPatternError, browserPolicyLine, defaultDuration, destinationDetail, modelEndpointTlsNote, scopeOptions, tlsExemptError, tlsExemptRows, waitsLine } from './networkAccessView';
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

describe('Require TLS view model (D284, D285, D290)', () => {
  const ex = [{ pattern: 'deb.debian.org:80', note: 'apt mirrors', addedBy: 'troy', addedAt: 1 }, { pattern: '10.0.0.0/8:80', addedAt: 2 }];

  it('lists the model endpoint first as automatic, then user exemptions with note and login', () => {
    expect(tlsExemptRows({ tls: 'allow-plain', tlsExempt: ex }, 'http://10.0.20.10:11434')).toEqual([
      { pattern: '10.0.20.10:11434', automatic: true, detail: 'Model endpoint (automatic)' },
      { pattern: 'deb.debian.org:80', automatic: false, detail: 'apt mirrors · added by troy' },
      { pattern: '10.0.0.0/8:80', automatic: false, detail: '' }
    ]);
  });

  it('reads "plain HTTP allowed" on every row while Require TLS is on', () => {
    expect(tlsExemptRows({ tls: 'require', tlsExempt: ex }, 'http://localhost:8099').map((r) => r.detail)).toEqual([
      'Model endpoint (automatic) · plain HTTP allowed',
      'apt mirrors · added by troy · plain HTTP allowed',
      'plain HTTP allowed'
    ]);
    expect(tlsExemptRows({ tls: 'require', tlsExempt: [] }, undefined)).toEqual([]);
  });

  it('validates new exemptions', () => {
    expect(tlsExemptError('', ex)).toBe('Enter a destination.');
    expect(tlsExemptError('http://x', ex)).toMatch(/host:port/);
    expect(tlsExemptError('Deb.Debian.org:80', ex)).toBe('deb.debian.org:80 is already exempt.');
    expect(tlsExemptError('10.0.20.10:11434', ex, 'http://10.0.20.10:11434')).toMatch(/model endpoint/);
    expect(tlsExemptError('a.example:80', Array.from({ length: 50 }, (_, i) => ({ pattern: `h${i}:80`, addedAt: 0 })))).toBe('At most 50 exemptions.');
    expect(tlsExemptError('*.corp.example:80', ex)).toBeNull();
  });

  it('notes a plain-HTTP model endpoint only', () => {
    expect(modelEndpointTlsNote('http://10.0.20.10:11434/v1')).toBe('Model endpoint 10.0.20.10:11434 stays reachable over plain HTTP.');
    expect(modelEndpointTlsNote('https://api.example.com')).toBeNull();
    expect(modelEndpointTlsNote(undefined)).toBeNull();
  });
});
