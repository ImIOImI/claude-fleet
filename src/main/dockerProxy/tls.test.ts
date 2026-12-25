import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ensureCa, ensureServerCert, issueClientCert, type CertPair, type ClientCert } from './certs';
import { DockerTlsListener } from './tls';

let dir: string;
let ca: CertPair;
let server: CertPair;
let a: ClientCert;
let b: ClientCert;
let foreign: ClientCert;
let listener: DockerTlsListener;
const targets = new Map<string, { attach: (s: Duplex) => void }>();

/** A target that answers its own id and closes. */
function echoTarget(id: string) {
  return { attach: (s: Duplex) => s.end(id) };
}

function dial(client?: CertPair): Promise<string> {
  const port = (listener.address() as AddressInfo).port;
  return new Promise((resolve) => {
    const s = tls.connect({
      host: '127.0.0.1',
      port,
      servername: 'host.docker.internal',
      ca: ca.certPem,
      cert: client?.certPem,
      key: client?.keyPem
    });
    let out = '';
    s.on('data', (c) => (out += c));
    s.on('error', () => resolve(`error:${out}`));
    s.on('close', () => resolve(out));
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dproxy-tls-'));
  ca = await ensureCa(join(dir, 'ca'));
  server = await ensureServerCert(join(dir, 'ca'), ca);
  a = await issueClientCert(ca, 'A');
  b = await issueClientCert(ca, 'B');
  foreign = await issueClientCert(await ensureCa(join(dir, 'other')), 'A');
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

afterEach(() => {
  listener?.close();
  targets.clear();
});

async function start(): Promise<void> {
  listener = new DockerTlsListener({ route: (id) => targets.get(id) });
  await listener.start({ host: '127.0.0.1', port: 0, server, caPem: ca.certPem });
  targets.set('A', echoTarget('A'));
  targets.set('B', echoTarget('B'));
  listener.pin('A', a.fingerprint);
  listener.pin('B', b.fingerprint);
}

describe('DockerTlsListener', () => {
  it('routes each pinned client cert to its own workspace', async () => {
    await start();
    expect(await Promise.all([dial(a), dial(b), dial(a)])).toEqual(['A', 'B', 'A']);
  });

  it('drops a connection without a client cert or with a foreign-CA cert', async () => {
    await start();
    expect(await dial()).not.toBe('A');
    expect(await dial(foreign)).not.toBe('A');
  });

  it('drops a CA-signed cert that is no longer pinned (rotated out)', async () => {
    await start();
    const rotated = await issueClientCert(ca, 'A');
    listener.pin('A', rotated.fingerprint);
    expect(await dial(a)).toBe('');
    expect(await dial(rotated)).toBe('A');
  });

  it('drops a pinned cert whose workspace proxy is gone, and after unpin', async () => {
    await start();
    targets.delete('A');
    expect(await dial(a)).toBe('');
    listener.unpin('B');
    expect(await dial(b)).toBe('');
  });

  it('names the port and the override when the port is taken', async () => {
    await start();
    const port = (listener.address() as AddressInfo).port;
    const second = new DockerTlsListener({ route: () => undefined });
    await expect(second.start({ host: '127.0.0.1', port, server, caPem: ca.certPem })).rejects.toThrow(
      `Docker access couldn't start: port ${port} is in use (set CLAUDE_FLEET_DOCKER_TCP_PORT).`
    );
  });
});
