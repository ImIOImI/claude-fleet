// Builds the gatekeeper's desired state (CONTRACT.md `PUT /v1/state`) from
// manifests and live facts. Pure.

import type { NetworkSubject, SubjectPolicy, WorkspaceNetwork } from '../../preload/networkPolicy.js';
import { WHOLE_INTERNET, type NetworkGrant } from '../../preload/networkAccess.js';
import { BROKER_SNI_PORT, BROKER_TCP_PORT, PROXY_PORT } from './constants.js';
import type { GatewayService } from './services.js';

export interface GatewayAllow {
  pattern: string;
  subject?: NetworkSubject;
  expiresAt?: number;
}

export interface GatewayWorkspaceState {
  id: string;
  listeners: { workspace: { address: string }; containers?: { address: string } };
  proxyPort: number;
  appEndpoints: { port: number; target: string }[];
  services: GatewayService[];
  brokerSni?: { target: string };
  policy: {
    workspace: { internet: string; local: string };
    containers: { internet: string; local: string };
    allow: GatewayAllow[];
  };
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

function subjectPolicy(f: WorkspaceFacts, subject: NetworkSubject, now: number): SubjectPolicy {
  const p = { ...f.network[subject] };
  const until = f.internetUntil?.[subject];
  if (until !== undefined && until > now) p.internet = 'allow';
  return p;
}

export interface BuildStateInput {
  revision: number;
  windows: boolean;
  workspaces: readonly WorkspaceFacts[];
  denyCidrs: readonly string[];
  /** Windows only: host loopback ports of the app's MCP and Docker proxy listeners. */
  mcpPort: number;
  dockerPort: number;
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
  for (const f of [...input.workspaces].sort((a, b) => a.id.localeCompare(b.id))) {
    if (!f.wsGatewayIp) continue;
    const appEndpoints = input.windows
      ? [
          { port: input.mcpPort, target: `${HOST_ENDPOINT}:${input.mcpPort}` },
          ...(f.dockerEnabled ? [{ port: input.dockerPort, target: `${HOST_ENDPOINT}:${input.dockerPort}` }] : [])
        ]
      : [];
    workspaces.push({
      id: f.id,
      listeners: {
        workspace: { address: f.wsGatewayIp },
        ...(f.backGatewayIp ? { containers: { address: f.backGatewayIp } } : {})
      },
      proxyPort: PROXY_PORT,
      appEndpoints,
      services: (f.services ?? []).map((x) => ({ ...x, names: [...x.names] })),
      ...(input.windows && f.workspaceIp ? { brokerSni: { target: `${f.workspaceIp}:${BROKER_TCP_PORT}` } } : {}),
      policy: {
        workspace: subjectPolicy(f, 'workspace', now),
        containers: subjectPolicy(f, 'containers', now),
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
