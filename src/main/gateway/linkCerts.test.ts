import { X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureLinkGatewayFiles,
  issueWorkspaceLinkCert,
  linkSan,
  removeWorkspaceLinkDir,
  sweepWorkspaceLinkCerts,
  workspaceLinkCertDue,
  workspaceLinkDir
} from './linkCerts';
import { ensureGatewayTls } from './tlsFiles';

vi.setConfig({ testTimeout: 60_000 });

const ID = '01KW0000000000000000000000';
const DAY = 86_400_000;
let ud: string;

beforeEach(() => {
  ud = mkdtempSync(join(tmpdir(), 'gw-link-'));
});
afterEach(() => rmSync(ud, { recursive: true, force: true }));

const read = (...p: string[]) => readFileSync(join(...p), 'utf8');

describe('workspace link certificates (D279)', () => {
  it('issues a 30-day client cert with the workspace SAN from the link CA, not the gateway CA', async () => {
    await ensureGatewayTls(ud);
    const dir = await issueWorkspaceLinkCert(ud, ID);
    expect(dir).toBe(workspaceLinkDir(ud, ID));
    const cert = new X509Certificate(read(dir, 'cert.pem'));
    const ca = new X509Certificate(read(dir, 'ca.pem'));
    expect(cert.subjectAltName).toBe(`URI:${linkSan(ID)}`);
    expect(linkSan(ID)).toBe(`spiffe://fleet/ws/${ID.toLowerCase()}`);
    expect(ca.subject).toBe('CN=claude-fleet link CA');
    expect(cert.checkIssued(ca)).toBe(true);
    expect(cert.checkIssued(new X509Certificate(read(ud, 'gateway', 'ca', 'ca.pem')))).toBe(false);
    expect(cert.keyUsage).toContain('1.3.6.1.5.5.7.3.2');
    const days = (new Date(cert.validTo).getTime() - Date.now()) / DAY;
    expect(days).toBeGreaterThan(29);
    expect(days).toBeLessThan(31);
    expect(existsSync(join(dir, 'key.pem'))).toBe(true);
  });

  it('reissues at every call and keeps the CA', async () => {
    const a = read(await issueWorkspaceLinkCert(ud, ID), 'cert.pem');
    const caA = read(ud, 'gateway', 'link-ca', 'ca.pem');
    const b = read(await issueWorkspaceLinkCert(ud, ID), 'cert.pem');
    expect(b).not.toBe(a);
    expect(read(ud, 'gateway', 'link-ca', 'ca.pem')).toBe(caA);
  });

  it('is due when missing or within 10 days of expiry; the sweep reissues only those', async () => {
    expect(workspaceLinkCertDue(ud, ID)).toBe(true);
    await issueWorkspaceLinkCert(ud, ID);
    await issueWorkspaceLinkCert(ud, 'OTHER');
    expect(workspaceLinkCertDue(ud, ID)).toBe(false);
    expect(workspaceLinkCertDue(ud, ID, new Date(Date.now() + 21 * DAY))).toBe(true);
    expect(await sweepWorkspaceLinkCerts(ud)).toEqual([]);
    const later = new Date(Date.now() + 21 * DAY);
    expect((await sweepWorkspaceLinkCerts(ud, later)).sort()).toEqual([ID, 'OTHER'].sort());
    expect(workspaceLinkCertDue(ud, ID, later)).toBe(false);
  });

  it('rejects a path-unsafe id and removes the dir', async () => {
    expect(() => workspaceLinkDir(ud, '../x')).toThrow(/Invalid workspace id/);
    await issueWorkspaceLinkCert(ud, ID);
    removeWorkspaceLinkDir(ud, ID);
    expect(existsSync(workspaceLinkDir(ud, ID))).toBe(false);
  });
});

describe('gateway v2 TLS files (D279, D280)', () => {
  it('writes link-server, link-ca, gateway-client, app-ca and the app MCP server cert', async () => {
    const files = await ensureLinkGatewayFiles(ud);
    const tls = join(ud, 'gateway', 'tls');
    const gwCa = new X509Certificate(read(tls, 'app-ca.pem'));
    const linkCa = new X509Certificate(read(tls, 'link-ca.pem'));
    expect(gwCa.subject).toBe('CN=claude-fleet gateway CA');
    expect(linkCa.subject).toBe('CN=claude-fleet link CA');
    const server = new X509Certificate(read(tls, 'link-server.pem'));
    expect(server.checkHost('cf-gateway')).toBe('cf-gateway');
    expect(server.checkIssued(linkCa)).toBe(true);
    const client = new X509Certificate(read(tls, 'gateway-client.pem'));
    expect(client.subjectAltName).toBe('URI:spiffe://fleet/gateway');
    expect(client.checkIssued(gwCa)).toBe(true);
    const mcp = new X509Certificate(files.mcpServer.certPem);
    expect(mcp.checkHost('host.docker.internal')).toBe('host.docker.internal');
    expect(mcp.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(mcp.checkIssued(gwCa)).toBe(true);
    expect(existsSync(join(ud, 'gateway', 'app', 'mcp-server-key.pem'))).toBe(true);
    const again = await ensureLinkGatewayFiles(ud);
    expect(again.mcpServer.certPem).toBe(files.mcpServer.certPem);
    expect(new X509Certificate(read(tls, 'gateway-client.pem')).fingerprint256).toBe(client.fingerprint256);
  });

  it('shares the gateway CA with the control certs', async () => {
    const t = await ensureGatewayTls(ud);
    const files = await ensureLinkGatewayFiles(ud);
    expect(files.gatewayCaPem).toBe(t.caPem);
  });
});
