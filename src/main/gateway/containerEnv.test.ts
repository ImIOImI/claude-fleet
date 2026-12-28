import { describe, expect, it } from 'vitest';
import { appEndpointHost, gatewayProxyEnv } from './containerEnv';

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
