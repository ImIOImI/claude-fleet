import { describe, expect, it } from 'vitest';
import { connectHead, errorResponse, gatewayRefusal, headEnd, parseProxyHead, parseResponseHead, ProxyError, proxyAuthOk, routeRequest } from './proxyHead.js';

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

describe('parent proxy heads', () => {
  it('builds an absolute-form head for a parent proxy, ws as http', () => {
    const r = routeRequest(parseProxyHead('GET ws://app:3000/socket?a=1 HTTP/1.1\r\nHost: app:3000\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nProxy-Authorization: Basic x'));
    if (r.kind !== 'forward') throw new Error('expected forward');
    expect(r.proxyHead.toString('latin1')).toBe('GET http://app:3000/socket?a=1 HTTP/1.1\r\nHost: app:3000\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    expect(r.head.toString('latin1').startsWith('GET /socket?a=1 HTTP/1.1\r\n')).toBe(true);
  });

  it('builds CONNECT heads, bracketing IPv6', () => {
    expect(connectHead('example.com', 443).toString()).toBe('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
    expect(connectHead('fd00::1', 80).toString()).toBe('CONNECT [fd00::1]:80 HTTP/1.1\r\nHost: [fd00::1]:80\r\n\r\n');
  });

  it('parses a response head once complete', () => {
    expect(parseResponseHead(Buffer.from('HTTP/1.1 403 Forbidden\r\ncontent-length: 3'))).toBeNull();
    const h = parseResponseHead(Buffer.from('HTTP/1.1 403 Forbidden\r\ncontent-length: 3\r\n\r\nabc'));
    expect(h).toEqual({ status: 403, headers: [['content-length', '3']], length: 45 });
    expect(() => parseResponseHead(Buffer.from('SSH-2.0\r\n\r\n'))).toThrow(ProxyError);
  });

  it('recognizes only Fleet refusals, under the new and the legacy prefix', () => {
    expect(gatewayRefusal(Buffer.from("fleet: x:1 isn't allowed for this workspace\n"))).toBe("fleet: x:1 isn't allowed for this workspace");
    // gateway images built before the rename still say claude-fleet:
    expect(gatewayRefusal(Buffer.from("claude-fleet: x:1 isn't allowed for this workspace\n"))).toBe("claude-fleet: x:1 isn't allowed for this workspace");
    expect(gatewayRefusal(Buffer.from('Forbidden'))).toBeNull();
    expect(gatewayRefusal(Buffer.from('fleetwood: no'))).toBeNull();
  });
});
