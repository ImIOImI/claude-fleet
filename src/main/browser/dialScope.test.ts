import { describe, expect, it } from 'vitest';
import { computeDialScope, firstHostV4, normalizeCidr, type NetworkFact } from './dialScope.js';

const owned = (id: string, name: string, ws: string, ipam: NetworkFact['ipam']): NetworkFact => ({
  id,
  name,
  labels: { 'claude-fleet.owner': ws },
  ipam
});

describe('computeDialScope', () => {
  it('is empty without owned networks (default bridge only)', () => {
    const scope = computeDialScope('W1', [{ name: 'bridge', networkId: 'b0', gateway: '172.17.0.1' }], []);
    expect(scope).toEqual({ allow: [], deny: ['172.17.0.1'] });
  });

  it('allows subnets of owned networks the container is attached to, denying their gateways', () => {
    const scope = computeDialScope(
      'W1',
      [
        { name: 'bridge', networkId: 'b0', gateway: '172.17.0.1' },
        { name: 'fleet-W1', networkId: 'n1', gateway: '172.30.0.1' }
      ],
      [
        owned('n1', 'fleet-W1', 'W1', [{ subnet: '172.30.0.0/16', gateway: '172.30.0.1' }, { subnet: 'fd00:1::/64', gateway: 'fd00:1::1' }]),
        owned('n2', 'compose_default', 'W1', [{ subnet: '172.31.0.0/16' }])
      ]
    );
    expect(scope.allow).toEqual(['172.30.0.0/16', 'fd00:1::/64']);
    expect(scope.deny).toEqual(['172.17.0.1', '172.30.0.1', 'fd00:1::1']);
  });

  it('ignores networks owned by another workspace or unlabelled, even when attached', () => {
    const scope = computeDialScope(
      'W1',
      [{ name: 'fleet-W2', networkId: 'n2' }, { name: 'shared', networkId: 'n3' }],
      [owned('n2', 'fleet-W2', 'W2', [{ subnet: '172.32.0.0/16' }]), { id: 'n3', name: 'shared', labels: {}, ipam: [{ subnet: '10.9.0.0/16' }] }]
    );
    expect(scope.allow).toEqual([]);
  });

  it('matches attachments by name too, and denies the first host when IPAM has no gateway', () => {
    const scope = computeDialScope('W1', [{ name: 'fleet-W1', networkId: '' }], [owned('n1', 'fleet-W1', 'W1', [{ subnet: '10.50.0.0/24' }])]);
    expect(scope).toEqual({ allow: ['10.50.0.0/24'], deny: ['10.50.0.1'] });
  });

  it('drops malformed subnets and gateways', () => {
    const scope = computeDialScope(
      'W1',
      [{ name: 'fleet-W1', networkId: 'n1', gateway: 'nope' }],
      [owned('n1', 'fleet-W1', 'W1', [{ subnet: 'garbage' }, { subnet: '10.0.0.0/33' }, { subnet: '10.1.0.0/16', gateway: 'x' }])]
    );
    expect(scope).toEqual({ allow: ['10.1.0.0/16'], deny: ['10.1.0.1'] });
  });
});

describe('cidr helpers', () => {
  it('normalizes cidrs', () => {
    expect(normalizeCidr(' 10.0.0.0/8 ')).toEqual({ addr: '10.0.0.0', bits: 8, family: 4 });
    expect(normalizeCidr('fd00::/8')).toEqual({ addr: 'fd00::', bits: 8, family: 6 });
    expect(normalizeCidr('fd00::/129')).toBeNull();
    expect(normalizeCidr('10.0.0.0')).toBeNull();
  });

  it('computes the first host', () => {
    expect(firstHostV4('172.30.5.9', 16)).toBe('172.30.0.1');
    expect(firstHostV4('10.0.0.0', 31)).toBeNull();
  });
});
