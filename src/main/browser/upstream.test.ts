import { describe, expect, it } from 'vitest';
import { destinationOf, GATEWAY_DOWN, hostCidr, isLoopbackHost, selectUpstream } from './upstream.js';

describe('isLoopbackHost', () => {
  it.each(['localhost', 'LOCALHOST', 'localhost.', '127.0.0.1', '127.1.2.3', '::1', '[::1]', '::ffff:127.0.0.1'])('%s is loopback', (h) => {
    expect(isLoopbackHost(h)).toBe(true);
  });
  it.each(['app', 'example.com', '10.0.0.1', '128.0.0.1', '::2', 'localhost.example.com', 'cf-gateway'])('%s is not', (h) => {
    expect(isLoopbackHost(h)).toBe(false);
  });
});

describe('selectUpstream', () => {
  it('dials directly when the workspace is not behind the gateway', () => {
    expect(selectUpstream('example.com', null)).toEqual({ kind: 'direct' });
  });

  it('sends everything but loopback to the gateway proxy port', () => {
    const gw = { address: '172.29.3.2' };
    expect(selectUpstream('example.com', gw)).toEqual({ kind: 'gateway', address: '172.29.3.2', port: 3128 });
    expect(selectUpstream('app', gw)).toEqual({ kind: 'gateway', address: '172.29.3.2', port: 3128 });
    expect(selectUpstream('10.0.20.10', gw)).toEqual({ kind: 'gateway', address: '172.29.3.2', port: 3128 });
    expect(selectUpstream('localhost', gw)).toEqual({ kind: 'direct' });
    expect(selectUpstream('example.com', { address: null, link: true })).toEqual({ kind: 'link', port: 3128 });
    expect(selectUpstream('127.0.0.1', { address: null, link: true })).toEqual({ kind: 'direct' });
    expect(selectUpstream('127.0.0.1', gw)).toEqual({ kind: 'direct' });
  });

  it('refuses rather than dialing directly when the gateway has no address', () => {
    expect(() => selectUpstream('example.com', { address: null })).toThrow(GATEWAY_DOWN);
    expect(selectUpstream('localhost', { address: null })).toEqual({ kind: 'direct' });
  });
});

describe('hostCidr', () => {
  it('is a single-address prefix', () => {
    expect(hostCidr('172.29.3.2')).toBe('172.29.3.2/32');
    expect(hostCidr('fd00::2')).toBe('fd00::2/128');
  });
});

describe('destinationOf', () => {
  it('matches the host:port the proxy saw', () => {
    expect(destinationOf('https://Example.com/x')).toBe('example.com:443');
    expect(destinationOf('http://app:3000/')).toBe('app:3000');
    expect(destinationOf('http://[::1]:8080/')).toBe('::1:8080');
    expect(destinationOf('about:blank')).toBeNull();
    expect(destinationOf('not a url')).toBeNull();
  });
});
