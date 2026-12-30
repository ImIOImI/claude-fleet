import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { BrowserProxy, type ProxyDial } from './proxy.js';

const proxies: BrowserProxy[] = [];
const servers: net.Server[] = [];
afterEach(() => {
  for (const p of proxies.splice(0)) p.close();
  for (const s of servers.splice(0)) s.close();
});

/** Upstream that records what it receives and answers with `reply`. */
async function upstream(reply: string): Promise<{ port: number; received: Promise<string> }> {
  let resolve!: (s: string) => void;
  const received = new Promise<string>((r) => (resolve = r));
  const server = net.createServer((sock) => {
    let got = '';
    sock.on('data', (d) => {
      got += d.toString();
      if (got.includes('\r\n\r\n') || got.includes('ping')) {
        resolve(got);
        sock.end(reply);
      }
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { port: (server.address() as net.AddressInfo).port, received };
}

function start(dial: ProxyDial): BrowserProxy {
  const p = new BrowserProxy(dial);
  proxies.push(p);
  return p;
}

async function roundTrip(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = net.connect(port, '127.0.0.1', () => c.write(request));
    let out = '';
    c.on('data', (d) => (out += d.toString()));
    c.on('end', () => resolve(out));
    c.on('error', reject);
  });
}

const auth = (p: BrowserProxy, pass = p.password): string =>
  `Proxy-Authorization: Basic ${Buffer.from(`${p.username}:${pass}`).toString('base64')}\r\n`;

describe('BrowserProxy', () => {
  it('answers 407 without credentials and never dials', async () => {
    const dialed: string[] = [];
    const p = start(async (h) => {
      dialed.push(h);
      throw new Error('no');
    });
    const out = await roundTrip(await p.port(), 'GET http://app:3000/ HTTP/1.1\r\nHost: app:3000\r\n\r\n');
    expect(out).toMatch(/^HTTP\/1\.1 407 /);
    expect(out).toContain('Proxy-Authenticate: Basic');
    expect(dialed).toEqual([]);
  });

  it('answers 407 for wrong credentials', async () => {
    const p = start(async () => {
      throw new Error('no');
    });
    const out = await roundTrip(await p.port(), `CONNECT app:443 HTTP/1.1\r\n${auth(p, 'nope')}\r\n`);
    expect(out).toMatch(/^HTTP\/1\.1 407 /);
  });

  it('forwards plain http through dial with the rewritten head', async () => {
    const up = await upstream('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi');
    const calls: Array<[string, number]> = [];
    const p = start(async (host, port) => {
      calls.push([host, port]);
      return net.connect(up.port, '127.0.0.1');
    });
    const out = await roundTrip(await p.port(), `GET http://app:3000/x HTTP/1.1\r\nHost: app:3000\r\n${auth(p)}\r\n`);
    expect(calls).toEqual([['app', 3000]]);
    expect(out).toBe('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi');
    const sent = await up.received;
    expect(sent).toBe('GET /x HTTP/1.1\r\nHost: app:3000\r\nConnection: close\r\n\r\n');
    expect(sent).not.toContain('Proxy-Authorization');
  });

  it('tunnels CONNECT and relays bytes after the 200', async () => {
    const up = await upstream('pong');
    const p = start(async (host, port) => {
      expect([host, port]).toEqual(['example.com', 443]);
      return net.connect(up.port, '127.0.0.1');
    });
    const out = await roundTrip(await p.port(), `CONNECT example.com:443 HTTP/1.1\r\n${auth(p)}\r\nping`);
    expect(out).toBe('HTTP/1.1 200 Connection Established\r\n\r\npong');
    expect(await up.received).toBe('ping');
  });

  it('answers 502 when the dial is refused', async () => {
    const p = start(async () => {
      throw new Error('10.0.0.5 is a private address outside this workspace\'s networks');
    });
    const out = await roundTrip(await p.port(), `GET http://10.0.0.5/ HTTP/1.1\r\n${auth(p)}\r\n`);
    expect(out).toMatch(/^HTTP\/1\.1 502 /);
    expect(out).toContain('private address');
  });

  it('answers 400 for a relative target after auth', async () => {
    const p = start(async () => {
      throw new Error('unused');
    });
    const out = await roundTrip(await p.port(), `GET / HTTP/1.1\r\n${auth(p)}\r\n`);
    expect(out).toMatch(/^HTTP\/1\.1 400 /);
  });

  it('uses a distinct secret per proxy', () => {
    const a = start(async () => {
      throw new Error('x');
    });
    const b = start(async () => {
      throw new Error('x');
    });
    expect(a.password).toMatch(/^[0-9a-f]{64}$/);
    expect(a.password).not.toBe(b.password);
  });

  it('answers its local host itself, never dialing it; CONNECT to it is refused', async () => {
    const dialed: string[] = [];
    const asked: string[] = [];
    const p = new BrowserProxy(
      async (h) => {
        dialed.push(h);
        throw new Error('no');
      },
      {
        local: {
          host: 'fleet-image.invalid',
          respond: async (method, path) => {
            asked.push(`${method} ${path}`);
            return Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
          }
        }
      }
    );
    proxies.push(p);
    const port = await p.port();
    const out = await roundTrip(port, `GET http://FLEET-IMAGE.invalid/abc/a.png?x=1 HTTP/1.1\r\nHost: fleet-image.invalid\r\n${auth(p)}\r\n`);
    expect(out).toBe('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
    expect(asked).toEqual(['GET /abc/a.png']);
    const tls = await roundTrip(port, `CONNECT fleet-image.invalid:443 HTTP/1.1\r\n${auth(p)}\r\n`);
    expect(tls).toMatch(/^HTTP\/1\.1 403 /);
    expect(dialed).toEqual([]);
    const unauth = await roundTrip(port, 'GET http://fleet-image.invalid/abc/a.png HTTP/1.1\r\n\r\n');
    expect(unauth).toMatch(/^HTTP\/1\.1 407 /);
    expect(asked).toHaveLength(1);
  });
});
