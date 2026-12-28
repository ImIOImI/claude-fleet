import { describe, expect, it } from 'vitest';
import { normalizeNetwork } from '../../preload/networkPolicy';
import { buildGatewayState, dockerHostDenyCidrs, endpointPatterns, tlsExemptPatterns, type WorkspaceFacts } from './state';

const ws = (over: Partial<WorkspaceFacts> = {}): WorkspaceFacts => ({
  id: 'WS1',
  network: normalizeNetwork(undefined),
  wsGatewayIp: '172.29.3.2',
  workspaceIp: '172.29.3.3',
  ...over
});

describe('buildGatewayState', () => {
  it('builds a Linux workspace entry with default policy and no app endpoints', () => {
    const s = buildGatewayState({ revision: 7, windows: false, workspaces: [ws()], denyCidrs: [], mcpPort: 7071, dockerPort: 7072 });
    expect(s).toEqual({
      revision: 7,
      egress: { denyCidrs: [] },
      workspaces: [{
        id: 'WS1',
        listeners: { workspace: { address: '172.29.3.2' } },
        proxyPort: 3128,
        appEndpoints: [],
        services: [],
        policy: {
          workspace: { internet: 'allow', local: 'deny' },
          containers: { internet: 'ask', local: 'deny' },
          allow: []
        }
      }]
    });
  });

  it('adds Windows app endpoints, broker SNI target and the shared broker port', () => {
    const s = buildGatewayState({ revision: 1, windows: true, workspaces: [ws({ dockerEnabled: true, backGatewayIp: '172.29.4.2' })], denyCidrs: ['192.168.65.0/24'], mcpPort: 7071, dockerPort: 7072 });
    const w = s.workspaces[0];
    expect(w.appEndpoints).toEqual([
      { port: 7071, target: 'host.docker.internal:7071' },
      { port: 7072, target: 'host.docker.internal:7072' }
    ]);
    expect(w.brokerSni).toEqual({ target: '172.29.3.3:7070' });
    expect(w.listeners.containers).toEqual({ address: '172.29.4.2' });
    expect(s.broker).toEqual({ port: 7073 });
    expect(s.egress.denyCidrs).toEqual(['192.168.65.0/24']);
  });

  it('forwards the Docker proxy only for Docker-enabled workspaces', () => {
    const s = buildGatewayState({ revision: 1, windows: true, workspaces: [ws()], denyCidrs: [], mcpPort: 7071, dockerPort: 7072 });
    expect(s.workspaces[0].appEndpoints.map((e) => e.port)).toEqual([7071]);
  });

  it('skips workspaces without a gateway address and sorts by id', () => {
    const s = buildGatewayState({
      revision: 1, windows: false, denyCidrs: [], mcpPort: 7071, dockerPort: 7072,
      workspaces: [ws({ id: 'WS2' }), ws({ id: 'WS0', wsGatewayIp: null }), ws({ id: 'WS1' })]
    });
    expect(s.workspaces.map((w) => w.id)).toEqual(['WS1', 'WS2']);
  });

  it('merges manifest allows, endpoint patterns and unexpired grants', () => {
    const network = normalizeNetwork({ workspace: { internet: 'deny', local: 'ask' }, allow: [{ pattern: 'pypi.org:443', subject: 'containers' }, { pattern: '10.0.20.10:11434' }] });
    const s = buildGatewayState({
      revision: 1, windows: false, denyCidrs: [], mcpPort: 7071, dockerPort: 7072, now: 1000,
      workspaces: [ws({
        network,
        endpointPatterns: ['10.0.20.10:11434'],
        grants: [{ pattern: 'a.com:443', subject: 'workspace', expiresAt: 2000 }, { pattern: 'old.com', expiresAt: 999 }]
      })]
    });
    expect(s.workspaces[0].policy).toEqual({
      workspace: { internet: 'deny', local: 'ask' },
      containers: { internet: 'ask', local: 'deny' },
      allow: [
        { pattern: 'pypi.org:443', subject: 'containers' },
        { pattern: '10.0.20.10:11434' },
        { pattern: 'a.com:443', subject: 'workspace', expiresAt: 2000 }
      ]
    });
  });
});

describe('endpointPatterns', () => {
  it('derives host:port with scheme defaults', () => {
    expect(endpointPatterns('http://10.0.20.10:11434')).toEqual(['10.0.20.10:11434']);
    expect(endpointPatterns('https://llm.example.com/v1')).toEqual(['llm.example.com:443']);
    expect(endpointPatterns('http://LLM.example.com')).toEqual(['llm.example.com:80']);
    expect(endpointPatterns(undefined)).toEqual([]);
    expect(endpointPatterns('not a url')).toEqual([]);
  });

  it('adds the Docker host IP for host.docker.internal', () => {
    expect(endpointPatterns('http://host.docker.internal:11434', '192.168.65.254')).toEqual(['host.docker.internal:11434', '192.168.65.254:11434']);
    expect(endpointPatterns('http://host.docker.internal:11434', null)).toEqual(['host.docker.internal:11434']);
  });
});

describe('dockerHostDenyCidrs', () => {
  it('adds Docker Desktop\'s VM network and resolved host addresses', () => {
    expect(dockerHostDenyCidrs({ operatingSystem: 'Docker Desktop' }, ['192.168.65.254', '192.168.65.254', 'fe80::1'])).toEqual(['192.168.65.0/24', '192.168.65.254/32']);
    expect(dockerHostDenyCidrs({ operatingSystem: 'Ubuntu 24.04' }, [])).toEqual([]);
    expect(dockerHostDenyCidrs({ operatingSystem: null }, ['172.17.0.1'])).toEqual(['172.17.0.1/32']);
  });
});

describe('buildGatewayState v2 (CONTRACT v2, D287)', () => {
  const base = { revision: 1, denyCidrs: [], mcpPort: 7071, dockerPort: 7072, mcpTlsPort: 7075 };

  it('stays v1 under contract 1: no link, no tls fields, brokerSni kept', () => {
    const s = buildGatewayState({ ...base, windows: true, contract: 1, workspaces: [ws({ linked: true })] });
    const w = s.workspaces[0];
    expect(w.link).toBeUndefined();
    expect(w.brokerSni).toEqual({ target: '172.29.3.3:7070' });
    expect(w.policy.workspace).toEqual({ internet: 'allow', local: 'deny' });
  });

  it('links a Windows workspace: MCP over TLS with the PROXY TLV, Docker on 7072, no brokerSni', () => {
    const s = buildGatewayState({ ...base, dockerPort: 7172, windows: true, contract: 2, workspaces: [ws({ id: '01KWABC', linked: true, dockerEnabled: true })] });
    const w = s.workspaces[0];
    expect(w.link).toEqual({ san: 'spiffe://fleet/ws/01kwabc', port: 7443 });
    expect(w.brokerSni).toBeUndefined();
    expect(w.appEndpoints).toEqual([
      { port: 7071, target: 'host.docker.internal:7075', tls: true, proxyTlv: true },
      { port: 7072, target: 'host.docker.internal:7172' }
    ]);
    expect(s.broker).toEqual({ port: 7073 });
  });

  it('keeps an unlinked workspace on v1 transport under contract 2, with tls fields', () => {
    const s = buildGatewayState({ ...base, windows: true, contract: 2, workspaces: [ws()] });
    const w = s.workspaces[0];
    expect(w.link).toBeUndefined();
    expect(w.brokerSni).toEqual({ target: '172.29.3.3:7070' });
    expect(w.appEndpoints).toEqual([{ port: 7071, target: 'host.docker.internal:7071' }]);
    expect(w.policy.workspace).toEqual({ internet: 'allow', local: 'deny', tls: 'allow-plain', tlsExempt: [] });
  });

  it('links a Linux workspace with no app endpoints', () => {
    const s = buildGatewayState({ ...base, windows: false, contract: 2, workspaces: [ws({ linked: true })] });
    expect(s.workspaces[0].link).toEqual({ san: 'spiffe://fleet/ws/ws1', port: 7443 });
    expect(s.workspaces[0].appEndpoints).toEqual([]);
  });

  it('sends tls and exemptions per subject, model endpoints first', () => {
    const network = normalizeNetwork({
      workspace: { tls: 'require', tlsExempt: [{ pattern: 'deb.debian.org:80', addedAt: 1 }] },
      containers: { tls: 'require', tlsExempt: [{ pattern: '*.corp.example:80', addedAt: 1 }, { pattern: '10.0.20.10:11434', addedAt: 1 }] }
    });
    const s = buildGatewayState({ ...base, windows: false, contract: 2, workspaces: [ws({ network, endpointPatterns: ['10.0.20.10:11434'] })] });
    expect(s.workspaces[0].policy.workspace).toEqual({ internet: 'allow', local: 'deny', tls: 'require', tlsExempt: ['10.0.20.10:11434', 'deb.debian.org:80'] });
    expect(s.workspaces[0].policy.containers.tlsExempt).toEqual(['10.0.20.10:11434', '*.corp.example:80']);
  });

  it('caps exemptions at 50 per subject', () => {
    const user = Array.from({ length: 50 }, (_, i) => `h${i}.example:80`);
    expect(tlsExemptPatterns(['10.0.0.1:80', 'host.docker.internal:80'], user)).toHaveLength(50);
    expect(tlsExemptPatterns(['10.0.0.1:80'], user)[0]).toBe('10.0.0.1:80');
  });
});
