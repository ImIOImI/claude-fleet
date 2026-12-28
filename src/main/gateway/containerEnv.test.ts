import { describe, expect, it } from 'vitest';
import { appDockerPort, appEndpointHost, gatewayProxyEnv, gatewayWorkspaceEnv, linkedWorkspaceEnv, withLaunchedProxyEnv } from './containerEnv';

describe('gatewayProxyEnv', () => {
  it('sets both cases of the proxy vars to the gateway', () => {
    const env = gatewayProxyEnv();
    for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) expect(env[k]).toBe('http://cf-gateway:3128');
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,cf-gateway');
    expect(env.no_proxy).toBe(env.NO_PROXY);
  });

  it('does not bypass the proxy for host.docker.internal', () => {
    expect(gatewayProxyEnv().NO_PROXY.split(',')).not.toContain('.internal');
  });

  it('appends peer names once', () => {
    expect(gatewayProxyEnv(['postgres', 'app', 'POSTGRES', ' ', 'cf-gateway']).NO_PROXY).toBe('localhost,127.0.0.1,cf-gateway,postgres,app');
  });
});

describe('appEndpointHost', () => {
  it('is the gateway behind it, the Docker host otherwise', () => {
    expect(appEndpointHost(true)).toBe('cf-gateway');
    expect(appEndpointHost(false)).toBe('host.docker.internal');
  });
});

describe('withLaunchedProxyEnv', () => {
  it('adds the gateway proxy and peer names to a launched container', () => {
    const env = withLaunchedProxyEnv(['A=1'], ['db', 'app']);
    expect(env).toEqual([
      'A=1',
      'HTTPS_PROXY=http://cf-gateway:3128',
      'https_proxy=http://cf-gateway:3128',
      'HTTP_PROXY=http://cf-gateway:3128',
      'http_proxy=http://cf-gateway:3128',
      'NO_PROXY=localhost,127.0.0.1,cf-gateway,db,app',
      'no_proxy=localhost,127.0.0.1,cf-gateway,db,app'
    ]);
  });

  it('leaves a variable the create body sets, in either case', () => {
    const env = withLaunchedProxyEnv(['https_proxy=http://corp:8080', 'NO_PROXY=*'], []);
    expect(env.filter((e) => /^https?_proxy=|^HTTPS?_PROXY=/i.test(e))).toEqual(['https_proxy=http://corp:8080', 'HTTP_PROXY=http://cf-gateway:3128', 'http_proxy=http://cf-gateway:3128']);
    expect(env.filter((e) => /^no_proxy=/i.test(e))).toEqual(['NO_PROXY=*']);
    expect(withLaunchedProxyEnv(null, []).length).toBe(6);
  });
});

describe('gatewayWorkspaceEnv', () => {
  it('adds the MCP address on Windows only', () => {
    expect(gatewayWorkspaceEnv('win32').CLAUDE_FLEET_MCP_TCP).toBe('cf-gateway:7071');
    expect(gatewayWorkspaceEnv('linux').CLAUDE_FLEET_MCP_TCP).toBeUndefined();
    expect(gatewayWorkspaceEnv('win32').HTTPS_PROXY).toBe('http://cf-gateway:3128');
  });
});

describe('linkedWorkspaceEnv (D286)', () => {
  it('Windows: shim on proxy, MCP and Docker; MCP and broker on loopback; no TCP_PORT', () => {
    const env = linkedWorkspaceEnv('win32', true);
    expect(env).toMatchObject({
      FLEET_SHIM_GATEWAY: 'cf-gateway:7443',
      FLEET_SHIM_CERT_DIR: '/fleet/link',
      FLEET_SHIM_LISTEN: 'proxy,mcp,docker',
      FLEET_SHIM_BROKER: '127.0.0.1:7070',
      HTTPS_PROXY: 'http://127.0.0.1:3128',
      http_proxy: 'http://127.0.0.1:3128',
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost,127.0.0.1',
      CLAUDE_FLEET_MCP_TCP: '127.0.0.1:7071',
      CLAUDE_FLEET_BROKER_TCP_ADDR: '127.0.0.1:7070'
    });
    expect(env.CLAUDE_FLEET_BROKER_TCP_PORT).toBeUndefined();
    expect(linkedWorkspaceEnv('win32', false).FLEET_SHIM_LISTEN).toBe('proxy,mcp');
  });

  it('Linux/macOS: proxy hop only; no broker TCP, no MCP address', () => {
    const env = linkedWorkspaceEnv('linux', true);
    expect(env.FLEET_SHIM_LISTEN).toBe('proxy');
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:3128');
    for (const k of ['FLEET_SHIM_BROKER', 'CLAUDE_FLEET_MCP_TCP', 'CLAUDE_FLEET_BROKER_TCP_ADDR', 'CLAUDE_FLEET_BROKER_TCP_PORT']) expect(env[k]).toBeUndefined();
  });

  it('linked app endpoints are on loopback, Docker on the shim port', () => {
    expect(appEndpointHost('link')).toBe('127.0.0.1');
    expect(appDockerPort('link', 7172)).toBe(7072);
    expect(appDockerPort(true, 7172)).toBe(7172);
  });
});
