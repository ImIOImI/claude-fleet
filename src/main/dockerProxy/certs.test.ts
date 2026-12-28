import { X509Certificate, createPrivateKey } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureCa, ensureServerCert, ensureServerCertAt, fingerprintOf, issueClientCert } from './certs';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dproxy-certs-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('docker proxy certificates', () => {
  it('creates the CA once and reloads it', async () => {
    const a = await ensureCa(dir);
    const b = await ensureCa(dir);
    expect(b.certPem).toBe(a.certPem);
    const ca = new X509Certificate(a.certPem);
    expect(ca.ca).toBe(true);
    expect(ca.checkIssued(ca)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(join(dir, 'ca-key.pem')).mode & 0o077).toBe(0);
  });

  it('issues a server cert for host.docker.internal and 127.0.0.1 signed by the CA', async () => {
    const ca = await ensureCa(dir);
    const s = await ensureServerCert(dir, ca);
    const cert = new X509Certificate(s.certPem);
    expect(cert.ca).toBe(false);
    expect(cert.verify(new X509Certificate(ca.certPem).publicKey)).toBe(true);
    expect(cert.checkHost('host.docker.internal')).toBe('host.docker.internal');
    expect(cert.checkHost('cf-gateway')).toBe('cf-gateway');
    expect(cert.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(cert.checkPrivateKey(createPrivateKey(s.keyPem))).toBe(true);
    expect((await ensureServerCert(dir, ca)).certPem).toBe(s.certPem);
  });

  it('reissues the server cert when it expires within 30 days', async () => {
    const ca = await ensureCa(dir);
    const s = await ensureServerCert(dir, ca);
    const notAfter = new Date(new X509Certificate(s.certPem).validTo).getTime();
    const later = new Date(notAfter - 29 * 86_400_000);
    expect((await ensureServerCert(dir, ca, later)).certPem).not.toBe(s.certPem);
  });

  it('reissues a server cert that lacks a required name', async () => {
    const ca = await ensureCa(dir);
    const old = await ensureServerCertAt(join(dir, 'server.pem'), join(dir, 'server-key.pem'), ca, 'CN=host.docker.internal', [
      { type: 'dns', value: 'host.docker.internal' },
      { type: 'ip', value: '127.0.0.1' }
    ]);
    const s = await ensureServerCert(dir, ca);
    expect(s.certPem).not.toBe(old.certPem);
    expect(new X509Certificate(s.certPem).checkHost('cf-gateway')).toBe('cf-gateway');
  });

  it('issues a fresh client cert per call, CN = workspace id, client-auth only', async () => {
    const ca = await ensureCa(dir);
    const a = await issueClientCert(ca, 'WS1');
    const b = await issueClientCert(ca, 'WS1');
    const cert = new X509Certificate(a.certPem);
    expect(cert.subject).toBe('CN=WS1');
    expect(cert.verify(new X509Certificate(ca.certPem).publicKey)).toBe(true);
    expect(cert.keyUsage).toEqual(['1.3.6.1.5.5.7.3.2']);
    expect(cert.checkPrivateKey(createPrivateKey(a.keyPem))).toBe(true);
    expect(a.fingerprint).toBe(fingerprintOf(a.certPem));
    expect(b.fingerprint).not.toBe(a.fingerprint);
  });
});
