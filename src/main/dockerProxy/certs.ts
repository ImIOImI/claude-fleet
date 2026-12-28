// X.509 for the Windows Docker proxy transport (D240, D241): an app CA, the
// listener's server cert and per-workspace client certs, all ECDSA P-256.
// The only importer of @peculiar/x509; loaded lazily so Linux/macOS never
// install its global Reflect polyfill.

import 'reflect-metadata';
import * as x509 from '@peculiar/x509';
import { X509Certificate, randomBytes, webcrypto } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type CryptoKey = webcrypto.CryptoKey;

x509.cryptoProvider.set(webcrypto as unknown as Parameters<typeof x509.cryptoProvider.set>[1]);

const ALG = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' } as const;
const DAY = 86_400_000;
const CA_DAYS = 3650;
const SERVER_DAYS = 730;
const CLIENT_DAYS = 365;
const RENEW_WITHIN_DAYS = 30;
// Tolerates clock skew between the host and Docker Desktop's VM.
const BACKDATE = 60 * 60 * 1000;
const SERVER_AUTH = '1.3.6.1.5.5.7.3.1';
const CLIENT_AUTH = '1.3.6.1.5.5.7.3.2';

export interface CertPair {
  certPem: string;
  keyPem: string;
}

export interface ClientCert extends CertPair {
  fingerprint: string;
}

/** The SHA-256 fingerprint in the form `tls.TLSSocket#getPeerCertificate().fingerprint256` reports. */
export function fingerprintOf(certPem: string): string {
  return new X509Certificate(certPem).fingerprint256;
}

/** Writes via a temp file so a reader never sees a partial PEM. */
export function writeAtomic(path: string, data: string, mode: number): void {
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, data, { mode });
  renameSync(tmp, path);
}

function serial(): string {
  const b = randomBytes(16);
  b[0] &= 0x7f;
  return b.toString('hex');
}

async function exportKey(key: CryptoKey): Promise<string> {
  const der = await webcrypto.subtle.exportKey('pkcs8', key);
  return x509.PemConverter.encode(der, 'PRIVATE KEY');
}

function importKey(pem: string): Promise<CryptoKey> {
  return webcrypto.subtle.importKey('pkcs8', x509.PemConverter.decodeFirst(pem), ALG, false, ['sign']);
}

async function issue(ca: CertPair, subject: string, days: number, extensions: x509.Extension[], now: Date): Promise<CertPair> {
  const keys = await webcrypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  const issuer = new x509.X509Certificate(ca.certPem);
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: serial(),
    subject,
    issuer: issuer.subject,
    notBefore: new Date(now.getTime() - BACKDATE),
    notAfter: new Date(now.getTime() + days * DAY),
    publicKey: keys.publicKey,
    signingKey: await importKey(ca.keyPem),
    signingAlgorithm: ALG,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      await x509.AuthorityKeyIdentifierExtension.create(issuer),
      ...extensions
    ]
  });
  return { certPem: cert.toString('pem'), keyPem: await exportKey(keys.privateKey) };
}

function readPair(certPath: string, keyPath: string): CertPair | null {
  if (!existsSync(certPath) || !existsSync(keyPath)) return null;
  return { certPem: readFileSync(certPath, 'utf8'), keyPem: readFileSync(keyPath, 'utf8') };
}

function writePair(pair: CertPair, certPath: string, keyPath: string): void {
  writeAtomic(keyPath, pair.keyPem, 0o600);
  writeAtomic(certPath, pair.certPem, 0o644);
}

/** The app CA in `dir` (`ca.pem`, `ca-key.pem`), created on first use and kept. `dir` is never mounted. */
export async function ensureCa(dir: string, now = new Date(), name = 'CN=claude-fleet docker proxy CA'): Promise<CertPair> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const certPath = join(dir, 'ca.pem');
  const keyPath = join(dir, 'ca-key.pem');
  const existing = readPair(certPath, keyPath);
  if (existing) return existing;
  const keys = await webcrypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial(),
    name,
    notBefore: new Date(now.getTime() - BACKDATE),
    notAfter: new Date(now.getTime() + CA_DAYS * DAY),
    keys,
    signingAlgorithm: ALG,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey)
    ]
  });
  const pair = { certPem: cert.toString('pem'), keyPem: await exportKey(keys.privateKey) };
  writePair(pair, certPath, keyPath);
  return pair;
}

export type SanEntry = { type: 'dns' | 'ip' | 'url'; value: string };

/** The Docker proxy listener's names; `cf-gateway` because workspaces behind the gateway reach it there (D255). */
export const DOCKER_SERVER_SANS: SanEntry[] = [
  { type: 'dns', value: 'host.docker.internal' },
  { type: 'dns', value: 'cf-gateway' },
  { type: 'ip', value: '127.0.0.1' }
];

function sanText(e: SanEntry): string {
  return e.type === 'dns' ? `DNS:${e.value}` : e.type === 'url' ? `URI:${e.value}` : `IP Address:${e.value}`;
}

/** `new X509Certificate(pem).subjectAltName` entries, e.g. `URI:spiffe://fleet/gateway`. */
export function sanTexts(certPem: string): Set<string> {
  return new Set((new X509Certificate(certPem).subjectAltName ?? '').split(',').map((s) => s.trim()).filter(Boolean));
}

export interface CertAtOptions {
  cn: string;
  sans: SanEntry[];
  eku: 'server' | 'client';
  days?: number;
  renewWithinDays?: number;
}

/**
 * The cert at `certPath`/`keyPath`, reissued when missing, within the renewal
 * window, not issued by `ca`, or missing one of `sans`.
 */
export async function ensureCertAt(certPath: string, keyPath: string, ca: CertPair, o: CertAtOptions, now = new Date()): Promise<CertPair> {
  const existing = readPair(certPath, keyPath);
  if (existing) {
    const c = new X509Certificate(existing.certPem);
    const fresh = new Date(c.validTo).getTime() - now.getTime() > (o.renewWithinDays ?? RENEW_WITHIN_DAYS) * DAY;
    const have = sanTexts(existing.certPem);
    const named = o.sans.every((e) => have.has(sanText(e)));
    if (fresh && named && c.checkIssued(new X509Certificate(ca.certPem))) return existing;
  }
  const pair = await issue(ca, o.cn, o.days ?? (o.eku === 'server' ? SERVER_DAYS : CLIENT_DAYS), [
    new x509.ExtendedKeyUsageExtension([o.eku === 'server' ? SERVER_AUTH : CLIENT_AUTH]),
    ...(o.sans.length ? [new x509.SubjectAlternativeNameExtension(o.sans)] : [])
  ], now);
  writePair(pair, certPath, keyPath);
  return pair;
}

/** A server cert at `certPath`/`keyPath` (see `ensureCertAt`). */
export function ensureServerCertAt(
  certPath: string,
  keyPath: string,
  ca: CertPair,
  cn: string,
  sans: SanEntry[],
  now = new Date()
): Promise<CertPair> {
  return ensureCertAt(certPath, keyPath, ca, { cn, sans, eku: 'server' }, now);
}

/** The listener's cert in `dir` (`server.pem`, `server-key.pem`). */
export function ensureServerCert(dir: string, ca: CertPair, now = new Date()): Promise<CertPair> {
  return ensureServerCertAt(join(dir, 'server.pem'), join(dir, 'server-key.pem'), ca, 'CN=host.docker.internal', DOCKER_SERVER_SANS, now);
}

/** A new client key and cert (CN = `name`, a workspace id for the Docker proxy). Not written; the caller places it. */
export async function issueClientCert(ca: CertPair, name: string, now = new Date(), opts: { sans?: SanEntry[]; days?: number } = {}): Promise<ClientCert> {
  const pair = await issue(ca, `CN=${name}`, opts.days ?? CLIENT_DAYS, [
    new x509.ExtendedKeyUsageExtension([CLIENT_AUTH]),
    ...(opts.sans?.length ? [new x509.SubjectAlternativeNameExtension(opts.sans)] : [])
  ], now);
  return { ...pair, fingerprint: fingerprintOf(pair.certPem) };
}
