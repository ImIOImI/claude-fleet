import { describe, expect, it } from 'vitest';
import { errorResponse, headEnd, parseProxyHead, ProxyError, proxyAuthOk, routeRequest } from './proxyHead.js';

const auth = (u: string, p: string): string => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

describe('parseProxyHead', () => {
  it('parses the request line and headers in order', () => {
    const h = parseProxyHead('GET http://app:3000/x HTTP/1.1\r\nHost: app:3000\r\nX-A: 1');
    expect(h).toEqual({ method: 'GET', target: 'http://app:3000/x', version: 'HTTP/1.1', headers: [['Host', 'app:3000'], ['X-A', '1']] });
  });

  it('rejects a malformed request line or header', () => {
    expect(() => parseProxyHead('GET\r\n')).toThrow(ProxyError);
    expect(() => parseProxyHead('GET / HTTP/2\r\n')).toThrow(ProxyError);
    expect(() => parseProxyHead('GET http://a/ HTTP/1.1\r\nnocolon')).toThrow(ProxyError);
  });

  it('finds the end of the head', () => {
    expect(headEnd(Buffer.from('GET / HTTP/1.1\r\n\r\nbody'))).toBe(18);
    expect(headEnd(Buffer.from('GET / HTTP/1.1\r\n'))).toBe(-1);
  });
});

describe('proxyAuthOk', () => {
  const head = (v?: string) => parseProxyHead(`CONNECT a:443 HTTP/1.1${v ? `\r\nProxy-Authorization: ${v}` : ''}`);
  it('accepts the exact credentials only', () => {
    expect(proxyAuthOk(head(auth('fleet', 's3cret')), 'fleet', 's3cret')).toBe(true);
    expect(proxyAuthOk(head(), 'fleet', 's3cret')).toBe(false);
    expect(proxyAuthOk(head(auth('fleet', 'wrong')), 'fleet', 's3cret')).toBe(false);
    expect(proxyAuthOk(head(auth('other', 's3cret')), 'fleet', 's3cret')).toBe(false);
    expect(proxyAuthOk(head('Bearer s3cret'), 'fleet', 's3cret')).toBe(false);
    expect(proxyAuthOk(head(auth('fleet', 's3cretX')), 'fleet', 's3cret')).toBe(false);
  });
});

describe('routeRequest', () => {
  it('routes CONNECT to host and port, IPv6 unbracketed', () => {
    expect(routeRequest(parseProxyHead('CONNECT example.com:443 HTTP/1.1'))).toEqual({ kind: 'connect', host: 'example.com', port: 443 });
    expect(routeRequest(parseProxyHead('CONNECT [::1]:8443 HTTP/1.1'))).toEqual({ kind: 'connect', host: '::1', port: 8443 });
  });

  it('rejects bad CONNECT targets', () => {
    for (const t of ['example.com', 'example.com:0', 'example.com:70000', 'a/b:80', 'http://x:80']) {
      expect(() => routeRequest(parseProxyHead(`CONNECT ${t} HTTP/1.1`)), t).toThrow(ProxyError);
    }
  });

  it('rewrites a forward request to origin-form, strips proxy headers, forces close', () => {
    const r = routeRequest(
      parseProxyHead(
        `GET http://app:3000/roster?week=14 HTTP/1.1\r\nHost: app:3000\r\nProxy-Authorization: ${auth('fleet', 'x')}\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\nAccept: */*`
      )
    );
    expect(r.kind).toBe('forward');
    if (r.kind !== 'forward') return;
    expect(r.host).toBe('app');
    expect(r.port).toBe(3000);
    expect(r.head.toString()).toBe('GET /roster?week=14 HTTP/1.1\r\nHost: app:3000\r\nAccept: */*\r\nConnection: close\r\n\r\n');
  });

  it('defaults to port 80 and adds Host when missing', () => {
    const r = routeRequest(parseProxyHead('GET http://localhost/ HTTP/1.1'));
    expect(r).toMatchObject({ kind: 'forward', host: 'localhost', port: 80 });
    if (r.kind === 'forward') expect(r.head.toString()).toBe('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
  });

  it('keeps Connection: Upgrade for websocket upgrades', () => {
    const r = routeRequest(parseProxyHead('GET ws://localhost:5173/hmr HTTP/1.1\r\nHost: localhost:5173\r\nConnection: Upgrade\r\nUpgrade: websocket'));
    if (r.kind !== 'forward') throw new Error('expected forward');
    expect(r.head.toString()).toBe('GET /hmr HTTP/1.1\r\nHost: localhost:5173\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });

  it('refuses non-http schemes, relative targets and URL credentials', () => {
    for (const t of ['/relative', 'ftp://a/', 'file:///etc/passwd', 'http://u:p@a/']) {
      expect(() => routeRequest(parseProxyHead(`GET ${t} HTTP/1.1`)), t).toThrow(ProxyError);
    }
  });
});

describe('errorResponse', () => {
  it('407 carries a Basic challenge', () => {
    const r = errorResponse(407, 'auth').toString();
    expect(r).toMatch(/^HTTP\/1\.1 407 Proxy Authentication Required\r\n/);
    expect(r).toContain('Proxy-Authenticate: Basic realm="claude-fleet"');
  });
});
