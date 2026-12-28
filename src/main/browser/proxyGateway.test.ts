import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { BrowserProxy, type BrowserProxyOptions } from './proxy.js';

const proxies: BrowserProxy[] = [];
const servers: net.Server[] = [];
afterEach(() => {
  for (const p of proxies.splice(0)) p.close();
  for (const s of servers.splice(0)) s.close();
});

const REFUSAL = 'claude-fleet: example.com:443 isn\'t allowed for this workspace\n';
const refused = (body = REFUSAL) =>
  `HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;

/**
 * A stand-in for the gateway's proxy listener: records each request head;
 * `answer` returns the response, or 'tunnel' to accept a CONNECT and echo.
 */
async function fakeGateway(answer: (head: string, body: Buffer) => string | 'tunnel' | null): Promise<{ port: number; heads: string[] }> {
  const heads: string[] = [];
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let tunneled = false;
    sock.on('data', (d) => {
      if (tunneled) {
        sock.write(Buffer.concat([Buffer.from('echo:'), d]));
        return;
      }
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = buf.subarray(0, end).toString('latin1');
      const body = buf.subarray(end + 4);
      const r = answer(head, body);
      if (r === null) return;
      if (heads.length === 0 || heads[heads.length - 1] !== head) heads.push(head);
      if (r === 'tunnel') {
        tunneled = true;
        sock.write('HTTP/1.1 200 OK\r\n\r\n');
        if (body.length) sock.write(Buffer.concat([Buffer.from('echo:'), body]));
      } else sock.end(r);
    });
    sock.on('error', () => undefined);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { port: (server.address() as net.AddressInfo).port, heads };
}

function start(gatewayPort: number | null, extra: BrowserProxyOptions = {}) {
  const direct: Array<[string, number]> = [];
  const refusals: Array<[string, number, string]> = [];
  const p = new BrowserProxy(
    async (host, port) => {
      direct.push([host, port]);
      throw new Error('direct dial not expected');
    },
    {
      parent: async () => (gatewayPort === null ? null : { label: 'the network gateway', dial: async () => net.connect(gatewayPort, '127.0.0.1') }),
      onRefused: (h, port, m) => refusals.push([h, port, m]),
      ...extra
    }
  );
  proxies.push(p);
  return { p, direct, refusals };
}

const auth = (p: BrowserProxy): string => `Proxy-Authorization: Basic ${Buffer.from(`${p.username}:${p.password}`).toString('base64')}\r\n`;

function roundTrip(port: number, request: string, untilIncludes?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = net.connect(port, '127.0.0.1', () => c.write(request));
    let out = '';
    c.on('data', (d) => {
      out += d.toString();
      if (untilIncludes && out.includes(untilIncludes)) {
        c.destroy();
        resolve(out);
      }
    });
    c.on('end', () => resolve(out));
    c.on('error', reject);
  });
}

describe('BrowserProxy through a parent proxy (gateway)', () => {
  it('forwards plain http in absolute form without the browser credentials', async () => {
    const gw = await fakeGateway(() => 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi');
    const { p, direct, refusals } = start(gw.port);
    const out = await roundTrip(await p.port(), `GET http://app:3000/x?y=1 HTTP/1.1\r\nHost: app:3000\r\nProxy-Connection: keep-alive\r\n${auth(p)}\r\n`);
    expect(out).toBe('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi');
    expect(gw.heads).toEqual(['GET http://app:3000/x?y=1 HTTP/1.1\r\nHost: app:3000\r\nConnection: close']);
    expect(direct).toEqual([]);
    expect(refusals).toEqual([]);
  });

  it('streams a request body to the gateway before any response', async () => {
    const payload = 'x'.repeat(256 * 1024);
    const gw = await fakeGateway((_head, body) => (body.length >= payload.length ? `HTTP/1.1 200 OK\r\nContent-Length: ${String(body.length).length}\r\n\r\n${body.length}` : null));
    const { p } = start(gw.port);
    const out = await roundTrip(
      await p.port(),
      `POST http://app:3000/up HTTP/1.1\r\nHost: app:3000\r\nContent-Length: ${payload.length}\r\n${auth(p)}\r\n${payload}`
    );
    expect(out.endsWith(`\r\n\r\n${payload.length}`)).toBe(true);
  });

  it('tunnels CONNECT via a CONNECT to the gateway', async () => {
    const gw = await fakeGateway(() => 'tunnel');
    const { p, direct } = start(gw.port);
    const out = await roundTrip(await p.port(), `CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n${auth(p)}\r\nping`, 'echo:ping');
    expect(out).toBe('HTTP/1.1 200 Connection Established\r\n\r\necho:ping');
    expect(gw.heads).toEqual(['CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443']);
    expect(direct).toEqual([]);
  });

  it('brackets IPv6 CONNECT targets', async () => {
    const gw = await fakeGateway(() => 'tunnel');
    const { p } = start(gw.port);
    await roundTrip(await p.port(), `CONNECT [fd00::5]:8443 HTTP/1.1\r\n${auth(p)}\r\nping`, 'echo:ping');
    expect(gw.heads[0]).toBe('CONNECT [fd00::5]:8443 HTTP/1.1\r\nHost: [fd00::5]:8443');
  });

  it('reports a refused CONNECT and answers 403 with the gateway message', async () => {
    const gw = await fakeGateway(() => refused());
    const { p, refusals } = start(gw.port);
    const out = await roundTrip(await p.port(), `CONNECT example.com:443 HTTP/1.1\r\n${auth(p)}\r\n`);
    expect(out).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
    expect(out).toContain("claude-fleet: example.com:443 isn't allowed for this workspace");
    expect(refusals).toEqual([['example.com', 443, "claude-fleet: example.com:443 isn't allowed for this workspace"]]);
  });

  it('reports a refused plain http request and relays the gateway response unchanged', async () => {
    const body = "claude-fleet: corp.test:80 isn't allowed for this workspace\n";
    const gw = await fakeGateway(() => refused(body));
    const { p, refusals } = start(gw.port);
    const out = await roundTrip(await p.port(), `GET http://corp.test/ HTTP/1.1\r\nHost: corp.test\r\n${auth(p)}\r\n`);
    expect(out).toBe(refused(body));
    expect(gw.heads[0]).toMatch(/^GET http:\/\/corp\.test\/ HTTP\/1\.1\r\n/);
    expect(refusals).toEqual([['corp.test', 80, body.trim()]]);
  });

  it('does not treat an origin 403 without the prefix as a refusal', async () => {
    const gw = await fakeGateway(() => refused('nope\n'));
    const { p, refusals } = start(gw.port);
    const out = await roundTrip(await p.port(), `GET http://site.test/ HTTP/1.1\r\n${auth(p)}\r\n`);
    expect(out).toContain('nope');
    expect(refusals).toEqual([]);
  });

  it('answers 502 for a non-200 CONNECT answer without the prefix', async () => {
    const gw = await fakeGateway(() => 'HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n');
    const { p, refusals } = start(gw.port);
    const out = await roundTrip(await p.port(), `CONNECT example.com:443 HTTP/1.1\r\n${auth(p)}\r\n`);
    expect(out).toMatch(/^HTTP\/1\.1 502 /);
    expect(out).toContain('the network gateway answered 503 for example.com:443');
    expect(refusals).toEqual([]);
  });

  it('answers 502 naming the gateway when it cannot be reached', async () => {
    const { p } = start(null, {
      parent: async () => ({
        label: 'the network gateway',
        dial: async () => {
          throw new Error('connection refused');
        }
      })
    });
    const out = await roundTrip(await p.port(), `GET http://app:3000/ HTTP/1.1\r\n${auth(p)}\r\n`);
    expect(out).toMatch(/^HTTP\/1\.1 502 /);
    expect(out).toContain("can't reach app:3000 through the network gateway: connection refused");
  });

  it('answers 502 when choosing the upstream fails, without dialing', async () => {
    const { p, direct } = start(null, {
      parent: async () => {
        throw new Error("the network gateway isn't running");
      }
    });
    const out = await roundTrip(await p.port(), `CONNECT example.com:443 HTTP/1.1\r\n${auth(p)}\r\n`);
    expect(out).toMatch(/^HTTP\/1\.1 502 /);
    expect(out).toContain("network gateway isn't running");
    expect(direct).toEqual([]);
  });

  it('dials directly when parent returns null', async () => {
    const { p, direct } = start(null);
    await roundTrip(await p.port(), `GET http://localhost:3000/ HTTP/1.1\r\n${auth(p)}\r\n`);
    expect(direct).toEqual([['localhost', 3000]]);
  });
});
