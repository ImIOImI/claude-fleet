// Builds the gatekeeper's desired state (CONTRACT.md `PUT /v1/state`) from
// manifests and live facts. Pure.

import { MAX_TLS_EXEMPT, type NetworkSubject, type WorkspaceNetwork } from '../../preload/networkPolicy.js';
import { WHOLE_INTERNET, type NetworkGrant } from '../../preload/networkAccess.js';
import { BROKER_SNI_PORT, BROKER_TCP_PORT, LINK_DOCKER_PORT, LINK_MCP_PORT, LINK_PORT, PROXY_PORT } from './constants.js';
import { linkSan } from './linkCerts.js';
import type { GatewayService } from './services.js';

export interface GatewayAllow {
  pattern: string;
  subject?: NetworkSubject;
  expiresAt?: number;
}

export interface GatewayWorkspaceState {
  id: string;
  listeners: { workspace: { address: string }; containers?: { address: string } };
  /** CONTRACT v2: the workspace's container runs fleet-shim (D287). */
  link?: { san: string; port: number };
  proxyPort: number;
  appEndpoints: GatewayAppEndpoint[];
  services: GatewayService[];
  brokerSni?: { target: string };
  policy: {
    workspace: GatewaySubjectPolicy;
    containers: GatewaySubjectPolicy;
    allow: GatewayAllow[];
  };
}

export interface GatewayAppEndpoint {
  port: number;
  target: string;
  /** v2, linked only: upstream mTLS (D280). */
  tls?: true;
  /** v2, linked only: PROXY v2 header with TLV 0xE0 = workspace id. */
  proxyTlv?: true;
}

export interface GatewaySubjectPolicy {
  internet: string;
  local: string;
  /** v2 only. */
  tls?: 'allow-plain' | 'require';
  /** v2 only: user exemptions plus model endpoint patterns, at most 50. */
  tlsExempt?: string[];
}

export interface GatewayState {
  revision: number;
  egress: { denyCidrs: string[] };
  workspaces: GatewayWorkspaceState[];
  broker?: { port: number };
}

export interface WorkspaceFacts {
  id: string;
  network: WorkspaceNetwork;
  /** The gateway's IP on `ws-<id>`; a workspace without one is left out. */
  wsGatewayIp: string | null;
  backGatewayIp?: string | null;
  /** The workspace container's IP on `ws-<id>` (Windows broker SNI target). */
  workspaceIp?: string | null;
  dockerEnabled?: boolean;
  /** Forwards to launched containers (`services.ts:deriveServices`). */
  services?: GatewayService[];
  /** Patterns for the workspace's configured model endpoint (allowed automatically, D251). */
  endpointPatterns?: string[];
  /** Time-limited grants. Expired ones are dropped. */
  grants?: GatewayAllow[];
  /** Per subject: the expiry of a live "whole internet" grant, which turns that subject's internet category to allow. */
  internetUntil?: Partial<Record<NetworkSubject, number>>;
  /** The container carries `claude-fleet.link=1`. Ignored under contract 1. */
  linked?: boolean;
}

/** Manifest `networkGrants` → allow entries plus whole-internet expiries. */
export function grantFacts(grants: readonly NetworkGrant[] | undefined): Pick<WorkspaceFacts, 'grants' | 'internetUntil'> {
  const allow: GatewayAllow[] = [];
  const internetUntil: Partial<Record<NetworkSubject, number>> = {};
  for (const g of grants ?? []) {
    for (const pattern of g.patterns) {
      if (pattern === WHOLE_INTERNET) internetUntil[g.subject] = Math.max(internetUntil[g.subject] ?? 0, g.expiresAt);
      else allow.push({ pattern, subject: g.subject, expiresAt: g.expiresAt });
    }
  }
  return { grants: allow, internetUntil };
}

function subjectPolicy(f: WorkspaceFacts, subject: NetworkSubject, now: number, v2: boolean): GatewaySubjectPolicy {
  const n = f.network[subject];
  const until = f.internetUntil?.[subject];
  const p: GatewaySubjectPolicy = { internet: until !== undefined && until > now ? 'allow' : n.internet, local: n.local };
  if (!v2) return p;
  p.tls = n.tls;
  p.tlsExempt = tlsExemptPatterns(f.endpointPatterns ?? [], n.tlsExempt.map((e) => e.pattern));
  return p;
}

/** Model endpoint patterns first (D285), then the user's, deduplicated and capped at the contract's 50. */
export function tlsExemptPatterns(automatic: readonly string[], user: readonly string[]): string[] {
  return [...new Set([...automatic, ...user].map((p) => p.toLowerCase()))].slice(0, MAX_TLS_EXEMPT);
}

export interface BuildStateInput {
  revision: number;
  windows: boolean;
  workspaces: readonly WorkspaceFacts[];
  denyCidrs: readonly string[];
  /** Windows only: host loopback ports of the app's MCP and Docker proxy listeners. */
  mcpPort: number;
  dockerPort: number;
  /** Windows only: the app's MCP TLS listener for linked workspaces (D280). */
  mcpTlsPort?: number;
  /** The running gateway's `GET /v1/health` `contract`; absent = 1. */
  contract?: number;
  now?: number;
}

const HOST_ENDPOINT = 'host.docker.internal';

function allowList(f: WorkspaceFacts, now: number): GatewayAllow[] {
  const out: GatewayAllow[] = [];
  const seen = new Set<string>();
  const add = (a: GatewayAllow) => {
    if (a.expiresAt !== undefined && a.expiresAt <= now) return;
    const key = `${a.pattern}|${a.subject ?? ''}|${a.expiresAt ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(a);
  };
  for (const e of f.network.allow) add({ pattern: e.pattern, ...(e.subject ? { subject: e.subject } : {}) });
  for (const p of f.endpointPatterns ?? []) add({ pattern: p });
  for (const g of f.grants ?? []) add(g);
  return out;
}

export function buildGatewayState(input: BuildStateInput): GatewayState {
  const now = input.now ?? Date.now();
  const workspaces: GatewayWorkspaceState[] = [];
  const v2 = (input.contract ?? 1) >= 2;
  for (const f of [...input.workspaces].sort((a, b) => a.id.localeCompare(b.id))) {
    if (!f.wsGatewayIp) continue;
    const linked = v2 && f.linked === true;
    const docker = f.dockerEnabled ? [{ port: linked ? LINK_DOCKER_PORT : input.dockerPort, target: `${HOST_ENDPOINT}:${input.dockerPort}` }] : [];
    const appEndpoints: GatewayAppEndpoint[] = !input.windows
      ? []
      : linked
        ? [{ port: LINK_MCP_PORT, target: `${HOST_ENDPOINT}:${input.mcpTlsPort ?? input.mcpPort}`, tls: true, proxyTlv: true }, ...docker]
        : [{ port: input.mcpPort, target: `${HOST_ENDPOINT}:${input.mcpPort}` }, ...docker];
    workspaces.push({
      id: f.id,
      listeners: {
        workspace: { address: f.wsGatewayIp },
        ...(f.backGatewayIp ? { containers: { address: f.backGatewayIp } } : {})
      },
      ...(linked ? { link: { san: linkSan(f.id), port: LINK_PORT } } : {}),
      proxyPort: PROXY_PORT,
      appEndpoints,
      services: (f.services ?? []).map((x) => ({ ...x, names: [...x.names] })),
      ...(input.windows && !linked && f.workspaceIp ? { brokerSni: { target: `${f.workspaceIp}:${BROKER_TCP_PORT}` } } : {}),
      policy: {
        workspace: subjectPolicy(f, 'workspace', now, v2),
        containers: subjectPolicy(f, 'containers', now, v2),
        allow: allowList(f, now)
      }
    });
  }
  return {
    revision: input.revision,
    egress: { denyCidrs: [...new Set(input.denyCidrs)].sort() },
    workspaces,
    ...(input.windows ? { broker: { port: BROKER_SNI_PORT } } : {})
  };
}

/** `host:port` patterns for a model endpoint's base URL; a host-name endpoint on the Docker host also gets the host's IP (DNS-rebinding rule). */
export function endpointPatterns(baseUrl: string | undefined, dockerHostIp?: string | null): string[] {
  if (!baseUrl) return [];
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    return [];
  }
  const port = u.port || (u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '');
  if (!port || !u.hostname) return [];
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const out = [`${host}:${port}`];
  if (host === HOST_ENDPOINT && dockerHostIp) out.push(`${dockerHostIp}:${port}`);
  return out;
}

/** Docker Desktop's VM network plus any resolved `host.docker.internal` addresses. */
export function dockerHostDenyCidrs(info: { operatingSystem?: string | null }, resolvedHostIps: readonly string[]): string[] {
  const out: string[] = [];
  if (/docker desktop/i.test(info.operatingSystem ?? '')) out.push('192.168.65.0/24');
  for (const ip of resolvedHostIps) {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) out.push(`${ip}/32`);
  }
  return [...new Set(out)];
}
