import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ensureCa, ensureCertAt, issueClientCert, type CertPair } from './dockerProxy/certs';
import { createLinkListener, encodeProxyV2, isGatewayPeer, linkedCaller, parseProxyV2, TLV_WORKSPACE_ID } from './mcpLink';

const SAN = 'spiffe://fleet/gateway';
const WS = '01KW0000000000000000000000';

describe('parseProxyV2', () => {
  it('reads the workspace TLV and the header length', () => {
    const h = encodeProxyV2(WS);
    const r = parseProxyV2(Buffer.concat([h, Buffer.from('token\n')]));
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(r.length).toBe(h.length);
    expect(r.tlvs.get(TLV_WORKSPACE_ID)?.toString()).toBe(WS);
  });

  it('asks for more on a partial header and refuses other bytes', () => {
    const h = encodeProxyV2(WS);
    expect(parseProxyV2(h.subarray(0, 5)).kind).toBe('more');
    expect(parseProxyV2(h.subarray(0, h.length - 1)).kind).toBe('more');
    expect(parseProxyV2(Buffer.from('GET / HTTP/1.1\r\n')).kind).toBe('bad');
    const v1 = Buffer.from(h);
    v1[12] = 0x11;
    expect(parseProxyV2(v1)).toEqual({ kind: 'bad', reason: 'unsupported PROXY version' });
  });
});

describe('linkedCaller (TLV/token cross-check)', () => {
  const map = new Map([['tok-a', WS], ['tok-b', 'OTHER']]);
  const lookup = (t: string) => map.get(t);
  it('accepts the token of the workspace the gateway named', () => {
    expect(linkedCaller('tok-a', WS, lookup)).toEqual({ ok: true, id: WS });
    expect(linkedCaller('tok-a', WS.toLowerCase(), lookup)).toEqual({ ok: true, id: WS });
  });
  it('refuses another workspace’s token and an unknown one', () => {
    expect(linkedCaller('tok-b', WS, lookup)).toEqual({ ok: false, reason: 'mismatch', tokenId: 'OTHER' });
    expect(linkedCaller('nope', WS, lookup)).toEqual({ ok: false, reason: 'unknown-token' });
  });
});

describe('isGatewayPeer', () => {
  it('needs the exact SAN URI', () => {
    expect(isGatewayPeer({ subjectaltname: `URI:${SAN}` } as tls.PeerCertificate, SAN)).toBe(true);
    expect(isGatewayPeer({ subjectaltname: 'DNS:cf-gateway' } as tls.PeerCertificate, SAN)).toBe(false);
    expect(isGatewayPeer(undefined, SAN)).toBe(false);
  });
});

describe('link listener (D280)', () => {
  let dir: string;
  let ca: CertPair;
  let server: CertPair;
  let gateway: CertPair;
  let appClient: CertPair;
  let otherCaClient: CertPair;
  let srv: Server | null = null;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mcp-link-'));
    ca = await ensureCa(join(dir, 'ca'), new Date(), 'CN=gw CA');
    server = await ensureCertAt(join(dir, 's.pem'), join(dir, 's-key.pem'), ca, { cn: 'CN=host.docker.internal', sans: [{ type: 'ip', value: '127.0.0.1' }, { type: 'dns', value: 'host.docker.internal' }], eku: 'server' });
    gateway = await issueClientCert(ca, 'cf-gateway', new Date(), { sans: [{ type: 'url', value: SAN }] });
    appClient = await issueClientCert(ca, 'claude-fleet-app');
    const other = await ensureCa(join(dir, 'other'), new Date(), 'CN=other CA');
    otherCaClient = await issueClientCert(other, 'cf-gateway', new Date(), { sans: [{ type: 'url', value: SAN }] });
    return () => rmSync(dir, { recursive: true, force: true });
  });
  afterEach(() => {
    srv?.close();
    srv = null;
  });

  async function listen(): Promise<{ port: number; seen: Promise<{ id: string; line: string } | { rejected: string }> }> {
    let resolve!: (v: { id: string; line: string } | { rejected: string }) => void;
    const seen = new Promise<{ id: string; line: string } | { rejected: string }>((r) => (resolve = r));
    srv = createLinkListener({
      cert: server.certPem,
      key: server.keyPem,
      ca: ca.certPem,
      peerSan: SAN,
      onConnection: (sock, id) => {
        sock.setEncoding('utf8');
        let buf = '';
        sock.on('data', (c: string) => {
          buf += c;
          const nl = buf.indexOf('\n');
          if (nl >= 0) {
            resolve({ id, line: buf.slice(0, nl) });
            sock.end('ok\n');
          }
        });
      },
      onReject: (reason) => resolve({ rejected: reason })
    });
    await new Promise<void>((r) => srv!.listen(0, '127.0.0.1', r));
    return { port: (srv!.address() as AddressInfo).port, seen };
  }

  function connectTls(port: number, client: CertPair, opts: { proxyBefore?: string; proxyInside?: string } = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      const raw = net.connect(port, '127.0.0.1', () => {
        if (opts.proxyBefore) raw.write(encodeProxyV2(opts.proxyBefore));
        const s = tls.connect({ socket: raw, ca: ca.certPem, cert: client.certPem, key: client.keyPem, servername: 'host.docker.internal' }, () => {
          if (opts.proxyInside) s.write(encodeProxyV2(opts.proxyInside));
          s.write('tok-a\n');
        });
        let out = '';
        s.setEncoding('utf8');
        s.on('data', (c: string) => (out += c));
        s.on('end', () => resolve(out));
        s.on('close', () => resolve(out));
        s.on('error', reject);
      });
      raw.on('error', reject);
    });
  }

  it('serves the gateway with the PROXY header before TLS (Envoy upstream_proxy_protocol)', async () => {
    const { port, seen } = await listen();
    const out = connectTls(port, gateway, { proxyBefore: WS });
    expect(await seen).toEqual({ id: WS, line: 'tok-a' });
    expect(await out).toBe('ok\n');
  });

  it('also accepts the PROXY header as the first bytes inside TLS', async () => {
    const { port, seen } = await listen();
    void connectTls(port, gateway, { proxyInside: WS }).catch(() => undefined);
    expect(await seen).toEqual({ id: WS, line: 'tok-a' });
  });

  it("refuses the app's own client cert (no gateway SAN)", async () => {
    const { port, seen } = await listen();
    void connectTls(port, appClient, { proxyBefore: WS }).catch(() => undefined);
    expect(await seen).toEqual({ rejected: 'peer is not the gateway' });
  });

  it('refuses a cert from another CA', async () => {
    const { port, seen } = await listen();
    void connectTls(port, otherCaClient, { proxyBefore: WS }).catch(() => undefined);
    const r = await seen;
    expect('rejected' in r && r.rejected.startsWith('TLS:')).toBe(true);
  });

  it('refuses a connection without the workspace TLV', async () => {
    const { port, seen } = await listen();
    const raw = net.connect(port, '127.0.0.1', () => raw.write('GET / HTTP/1.1\r\n\r\n'));
    raw.on('error', () => undefined);
    expect(await seen).toEqual({ rejected: 'no PROXY v2 signature' });
  });
});
