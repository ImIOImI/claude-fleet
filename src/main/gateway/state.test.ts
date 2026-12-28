import { describe, expect, it } from 'vitest';
import { normalizeNetwork } from '../../preload/networkPolicy';
import { buildGatewayState, dockerHostDenyCidrs, endpointPatterns, type WorkspaceFacts } from './state';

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
