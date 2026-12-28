import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BrokerClient, FrameReader, FrameType } from '../broker';
import { ensureCa, issueClientCert } from '../dockerProxy/certs';
import { windowsBrokerEndpoint } from './brokerEndpoint';
import { GatekeeperClient } from './control';
import { ensureGatewayTls } from './tlsFiles';
import { FakeGatekeeper } from './__fixtures__/fakeGatekeeper';

const ID = '01KW0000000000000000000000';
let ud: string;

beforeEach(() => {
  ud = mkdtempSync(join(tmpdir(), 'gw-tls-'));
});
afterEach(() => rmSync(ud, { recursive: true, force: true }));

describe('gateway certificates', () => {
  it('writes the control, broker and client-CA files and keeps them across calls', async () => {
    const t = await ensureGatewayTls(ud);
    const dir = join(ud, 'gateway', 'tls');
    const ca = new X509Certificate(readFileSync(join(dir, 'client-ca.pem'), 'utf8'));
    expect(ca.subject).toBe('CN=claude-fleet gateway CA');
    const control = new X509Certificate(readFileSync(join(dir, 'server.pem'), 'utf8'));
    expect(control.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(control.checkIssued(ca)).toBe(true);
    const broker = new X509Certificate(readFileSync(join(dir, 'broker-server.pem'), 'utf8'));
    expect(broker.checkHost(`${ID.toLowerCase()}.broker.fleet`)).toBeTruthy();
    expect(broker.checkHost('cf-gateway')).toBeUndefined();
    const again = await ensureGatewayTls(ud);
    expect(again.client.certPem).toBe(t.client.certPem);
    expect(new X509Certificate(readFileSync(join(dir, 'broker-server.pem'), 'utf8')).fingerprint256).toBe(broker.fingerprint256);
  });

  it('uses a CA separate from the Docker proxy CA', async () => {
    const t = await ensureGatewayTls(ud);
    const docker = await ensureCa(join(ud, 'docker-ca'));
    expect(docker.certPem).not.toBe(t.caPem);
  });
});

describe('control over mTLS (Windows transport)', () => {
  let gk: FakeGatekeeper;
  let server: https.Server;
  let port: number;

  beforeEach(async () => {
    await ensureGatewayTls(ud);
    const dir = join(ud, 'gateway', 'tls');
    gk = new FakeGatekeeper();
    server = https.createServer({
      cert: readFileSync(join(dir, 'server.pem')),
      key: readFileSync(join(dir, 'server-key.pem')),
      ca: readFileSync(join(dir, 'client-ca.pem')),
      requestCert: true,
      rejectUnauthorized: true
    }, (req, res) => gk.handle(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    gk.dropStreams();
    await new Promise((r) => server.close(r));
  });

  it('connects with the app client cert', async () => {
    const t = await ensureGatewayTls(ud);
    const c = new GatekeeperClient({ kind: 'tls', host: '127.0.0.1', port, ca: t.caPem, cert: t.client.certPem, key: t.client.keyPem });
    expect((await c.health()).ok).toBe(true);
  });

  it('refuses a workspace Docker client cert (other CA)', async () => {
    const t = await ensureGatewayTls(ud);
    const dockerCa = await ensureCa(join(ud, 'docker-ca'));
    const ws = await issueClientCert(dockerCa, ID);
    const c = new GatekeeperClient({ kind: 'tls', host: '127.0.0.1', port, ca: t.caPem, cert: ws.certPem, key: ws.keyPem });
    await expect(c.health()).rejects.toThrow();
  });
});

describe('broker through the gateway SNI listener', () => {
  it('resolves a container on ws-<id> to 127.0.0.1:7073 with SNI and the gateway CA', () => {
    const ep = windowsBrokerEndpoint(ID, { NetworkSettings: { Networks: { [`ws-${ID}`]: {} } } }, () => ({ ca: 'CA', cert: 'C', key: 'K' }));
    expect(ep).toEqual({ host: '127.0.0.1', port: 7073, tls: { servername: `${ID.toLowerCase()}.broker.fleet`, ca: 'CA', cert: 'C', key: 'K' } });
  });

  it('keeps the published 7070 for a container not yet moved', () => {
    const ep = windowsBrokerEndpoint(ID, { NetworkSettings: { Networks: { [`fleet-${ID}`]: {} }, Ports: { '7070/tcp': [{ HostIp: '127.0.0.1', HostPort: '50123' }] } } }, () => null);
    expect(ep).toEqual({ host: '127.0.0.1', port: 50123 });
    expect(() => windowsBrokerEndpoint(ID, { NetworkSettings: { Networks: {} } }, () => null)).toThrow(/not published/);
    expect(() => windowsBrokerEndpoint(ID, { NetworkSettings: { Networks: { [`ws-${ID}`]: {} } } }, () => null)).toThrow(/certificates/);
  });

  it('handshakes with SNI and the app client cert, verifies the broker cert and sends AUTH first', async () => {
    const t = await ensureGatewayTls(ud);
    const dir = join(ud, 'gateway', 'tls');
    let sni: string | undefined;
    const first = new Promise<{ type: FrameType; payload: Buffer }>((resolve) => {
      const server = tls.createServer({
        cert: readFileSync(join(dir, 'broker-server.pem')),
        key: readFileSync(join(dir, 'broker-server-key.pem')),
        ca: readFileSync(join(dir, 'client-ca.pem')),
        requestCert: true,
        rejectUnauthorized: true
      }, (s) => {
        sni = s.servername || undefined;
        const r = new FrameReader();
        s.on('data', (c: Buffer) => {
          r.push(c);
          for (const f of r.consume()) {
            resolve(f);
            s.destroy();
            server.close();
          }
        });
      });
      server.listen(0, '127.0.0.1', async () => {
        const port = (server.address() as AddressInfo).port;
        const ep = windowsBrokerEndpoint(ID, { NetworkSettings: { Networks: { [`ws-${ID}`]: {} } } }, () => ({ ca: t.caPem, cert: t.client.certPem, key: t.client.keyPem }));
        const client = new BrokerClient({ ...ep, port, token: 'tok' });
        client.on('error', () => {});
        await client.ready();
      });
    });
    const f = await first;
    expect(sni).toBe(`${ID.toLowerCase()}.broker.fleet`);
    expect(f.type).toBe(FrameType.AUTH);
    expect(JSON.parse(f.payload.toString('utf8'))).toEqual({ token: 'tok' });
  });

  it('rejects a broker cert from another CA', async () => {
    const t = await ensureGatewayTls(ud);
    const other = await ensureCa(join(ud, 'other'), new Date(), 'CN=other');
    const { ensureServerCertAt } = await import('../dockerProxy/certs');
    const bad = await ensureServerCertAt(join(ud, 'b.pem'), join(ud, 'bk.pem'), other, 'CN=x', [{ type: 'dns', value: '*.broker.fleet' }]);
    const server = tls.createServer({ cert: bad.certPem, key: bad.keyPem }, (s) => s.destroy());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const client = new BrokerClient({ host: '127.0.0.1', port, tls: { servername: `${ID.toLowerCase()}.broker.fleet`, ca: t.caPem, cert: t.client.certPem, key: t.client.keyPem } });
    await expect(client.ready()).rejects.toThrow();
    server.close();
  });
});
