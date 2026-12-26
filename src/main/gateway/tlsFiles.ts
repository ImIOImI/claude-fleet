// Windows gateway certificates. A gateway-only CA, separate from the Docker
// proxy CA: workspaces hold Docker client certs from that one and can reach
// the gateway's container ports, so it must not be accepted for control.
//
//   <userData>/gateway/ca/      gateway CA (never mounted)
//   <userData>/gateway/client/  the app's control client cert (never mounted)
//   <userData>/gateway/tls/     mounted read-only at /etc/gatekeeper/tls:
//     server.pem, server-key.pem  control listener (127.0.0.1, localhost)
//     client-ca.pem               gateway CA cert (verifies the app's client cert)
//     broker-server.pem, broker-server-key.pem  broker SNI listener (*.broker.fleet; requires the app client cert)

import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import type { CertPair } from '../dockerProxy/certs.js';

export interface GatewayTls {
  caPem: string;
  client: CertPair;
  tlsDir: string;
}

export function gatewayDir(userData: string): string {
  return join(userData, 'gateway');
}

export function gatewayTlsDir(userData: string): string {
  return join(gatewayDir(userData), 'tls');
}

export function gatewayRunDir(userData: string): string {
  return join(gatewayDir(userData), 'run');
}

export const BROKER_CERT_SANS = [{ type: 'dns' as const, value: '*.broker.fleet' }];
export const CONTROL_CERT_SANS = [
  { type: 'ip' as const, value: '127.0.0.1' },
  { type: 'dns' as const, value: 'localhost' }
];

/** Creates or renews every gateway cert; the client cert is reused until near expiry. */
export async function ensureGatewayTls(userData: string, now = new Date()): Promise<GatewayTls> {
  const { ensureCa, ensureServerCertAt, issueClientCert, writeAtomic } = await import('../dockerProxy/certs.js');
  const { X509Certificate } = await import('node:crypto');
  const { existsSync, readFileSync } = await import('node:fs');
  const base = gatewayDir(userData);
  const tlsDir = gatewayTlsDir(userData);
  const clientDir = join(base, 'client');
  mkdirSync(tlsDir, { recursive: true });
  mkdirSync(clientDir, { recursive: true, mode: 0o700 });
  const ca = await ensureCa(join(base, 'ca'), now, 'CN=claude-fleet gateway CA');
  await ensureServerCertAt(join(tlsDir, 'server.pem'), join(tlsDir, 'server-key.pem'), ca, 'CN=cf-gateway control', CONTROL_CERT_SANS, now);
  await ensureServerCertAt(join(tlsDir, 'broker-server.pem'), join(tlsDir, 'broker-server-key.pem'), ca, 'CN=broker.fleet', BROKER_CERT_SANS, now);
  writeAtomic(join(tlsDir, 'client-ca.pem'), ca.certPem, 0o644);

  const certPath = join(clientDir, 'cert.pem');
  const keyPath = join(clientDir, 'key.pem');
  let client: CertPair | null = null;
  if (existsSync(certPath) && existsSync(keyPath)) {
    const pem = readFileSync(certPath, 'utf8');
    const c = new X509Certificate(pem);
    const fresh = new Date(c.validTo).getTime() - now.getTime() > 30 * 86_400_000;
    if (fresh && c.checkIssued(new X509Certificate(ca.certPem))) client = { certPem: pem, keyPem: readFileSync(keyPath, 'utf8') };
  }
  if (!client) {
    const issued = await issueClientCert(ca, 'claude-fleet-app', now);
    writeAtomic(keyPath, issued.keyPem, 0o600);
    writeAtomic(certPath, issued.certPem, 0o644);
    client = { certPem: issued.certPem, keyPem: issued.keyPem };
  }
  return { caPem: ca.certPem, client, tlsDir };
}
