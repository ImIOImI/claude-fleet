// Workspace mTLS link certificates (D279, D280). The link CA is separate from
// the gateway CA: gateway-CA client certs open gatekeeper control and the
// broker listener, so none may sit inside a workspace.
//
//   <userData>/gateway/link-ca/   link CA (never mounted)
//   <userData>/gateway/ws/<id>/   cert.pem, key.pem, ca.pem; mounted read-only at /fleet/link in that container only
//   <userData>/gateway/app/       mcp-server.pem/-key.pem, the app's MCP TLS listener (never mounted)
//   <userData>/gateway/tls/       adds link-server.pem/-key.pem, link-ca.pem, gateway-client.pem/-key.pem, app-ca.pem

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { join } from 'node:path';
import type { CertPair } from '../dockerProxy/certs.js';
import { gatewayDir, gatewayTlsDir } from './tlsFiles.js';

export const LINK_SAN_PREFIX = 'spiffe://fleet/ws/';
export const GATEWAY_PEER_SAN = 'spiffe://fleet/gateway';
export const CONTAINER_LINK_DIR = '/fleet/link';
export const LINK_CERT_DAYS = 30;
export const LINK_RENEW_DAYS = 10;
const DAY = 86_400_000;
const ID_RE = /^[a-zA-Z0-9_-]+$/;

export function linkSan(id: string): string {
  return `${LINK_SAN_PREFIX}${id.toLowerCase()}`;
}

export function linkCaDir(userData: string): string {
  return join(gatewayDir(userData), 'link-ca');
}

export function workspaceLinkDir(userData: string, id: string): string {
  if (!ID_RE.test(id)) throw new Error(`Invalid workspace id "${id}"`);
  return join(gatewayDir(userData), 'ws', id);
}

export function appCertDir(userData: string): string {
  return join(gatewayDir(userData), 'app');
}

const loadCerts = () => import('../dockerProxy/certs.js');

function ensureLinkCa(userData: string, now: Date): Promise<CertPair> {
  return loadCerts().then((c) => c.ensureCa(linkCaDir(userData), now, 'CN=claude-fleet link CA'));
}

/** Writes a fresh 30-day workspace cert (SAN URI `spiffe://fleet/ws/<id>`); called at every container start. */
export async function issueWorkspaceLinkCert(userData: string, id: string, now = new Date()): Promise<string> {
  const { issueClientCert, writeAtomic } = await loadCerts();
  const dir = workspaceLinkDir(userData, id);
  const ca = await ensureLinkCa(userData, now);
  const pair = await issueClientCert(ca, id, now, { sans: [{ type: 'url', value: linkSan(id) }], days: LINK_CERT_DAYS });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomic(join(dir, 'ca.pem'), ca.certPem, 0o644);
  writeAtomic(join(dir, 'key.pem'), pair.keyPem, 0o600);
  writeAtomic(join(dir, 'cert.pem'), pair.certPem, 0o644);
  return dir;
}

/** Missing, unreadable, within 10 days of expiry, or not from the current link CA. */
export function workspaceLinkCertDue(userData: string, id: string, now = new Date()): boolean {
  try {
    const cert = new X509Certificate(readFileSync(join(workspaceLinkDir(userData, id), 'cert.pem'), 'utf8'));
    const ca = new X509Certificate(readFileSync(join(linkCaDir(userData), 'ca.pem'), 'utf8'));
    return new Date(cert.validTo).getTime() - now.getTime() <= LINK_RENEW_DAYS * DAY || !cert.checkIssued(ca);
  } catch {
    return true;
  }
}

export function removeWorkspaceLinkDir(userData: string, id: string): void {
  rmSync(workspaceLinkDir(userData, id), { recursive: true, force: true });
}

/** Ids with a cert dir, i.e. workspaces whose container was created linked. */
export function linkedWorkspaceDirs(userData: string): string[] {
  const root = join(gatewayDir(userData), 'ws');
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && ID_RE.test(d.name)).map((d) => d.name);
}

/** Reissues every workspace cert that is due; returns the ids reissued. */
export async function sweepWorkspaceLinkCerts(userData: string, now = new Date()): Promise<string[]> {
  const out: string[] = [];
  for (const id of linkedWorkspaceDirs(userData)) {
    if (!workspaceLinkCertDue(userData, id, now)) continue;
    await issueWorkspaceLinkCert(userData, id, now);
    out.push(id);
  }
  return out;
}

export interface LinkGatewayFiles {
  gatewayCaPem: string;
  /** The app's MCP TLS listener cert (gateway CA, SAN DNS host.docker.internal, IP 127.0.0.1). */
  mcpServer: CertPair;
}

export const LINK_SERVER_SANS = [{ type: 'dns' as const, value: 'cf-gateway' }];
export const MCP_SERVER_SANS = [
  { type: 'dns' as const, value: 'host.docker.internal' },
  { type: 'ip' as const, value: '127.0.0.1' }
];

/** Creates or renews the v2 files in the gateway's tls dir and the app's MCP server cert. */
export async function ensureLinkGatewayFiles(userData: string, now = new Date()): Promise<LinkGatewayFiles> {
  const { ensureCa, ensureCertAt, writeAtomic } = await loadCerts();
  const tlsDir = gatewayTlsDir(userData);
  const appDir = appCertDir(userData);
  mkdirSync(tlsDir, { recursive: true });
  mkdirSync(appDir, { recursive: true, mode: 0o700 });
  const gatewayCa = await ensureCa(join(gatewayDir(userData), 'ca'), now, 'CN=claude-fleet gateway CA');
  const linkCa = await ensureLinkCa(userData, now);
  await ensureCertAt(join(tlsDir, 'link-server.pem'), join(tlsDir, 'link-server-key.pem'), linkCa, { cn: 'CN=cf-gateway link', sans: LINK_SERVER_SANS, eku: 'server' }, now);
  writeAtomic(join(tlsDir, 'link-ca.pem'), linkCa.certPem, 0o644);
  writeAtomic(join(tlsDir, 'app-ca.pem'), gatewayCa.certPem, 0o644);
  await ensureCertAt(
    join(tlsDir, 'gateway-client.pem'),
    join(tlsDir, 'gateway-client-key.pem'),
    gatewayCa,
    { cn: 'CN=cf-gateway', sans: [{ type: 'url', value: GATEWAY_PEER_SAN }], eku: 'client', days: 365 },
    now
  );
  const mcpServer = await ensureCertAt(join(appDir, 'mcp-server.pem'), join(appDir, 'mcp-server-key.pem'), gatewayCa, { cn: 'CN=host.docker.internal', sans: MCP_SERVER_SANS, eku: 'server' }, now);
  return { gatewayCaPem: gatewayCa.certPem, mcpServer };
}
