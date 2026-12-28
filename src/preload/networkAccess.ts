// On-demand network access (D253/D254): request and grant payloads, built-in
// host groups, destination parsing and classification, and the pattern
// matching main and the renderer share.

import type { AccessGrantDuration } from './accessRequests.js';
import { isValidNetworkPattern, type NetworkAllowEntry, type NetworkSubject, type WorkspaceNetwork } from './networkPolicy.js';

export type NetworkCategory = 'internet' | 'local';

/** Pattern of a grant for every public address (the subject's internet category). Not valid in the gatekeeper grammar, so never sent as a pattern. */
export const WHOLE_INTERNET = '*';

/** A temporary grant (manifest `networkGrants`). Forever approvals are `network.allow` entries instead. */
export interface NetworkGrant {
  id: string;
  subject: NetworkSubject;
  /** Gatekeeper patterns, or [WHOLE_INTERNET]. */
  patterns: string[];
  /** What the popup's scope showed, e.g. `pypi.org:443` or `PyPI`. */
  label: string;
  expiresAt: number;
  grantedAt: number;
  grantedBy: string | null;
}

export const MAX_NETWORK_GRANTS = 100;

export interface HostGroup {
  id: string;
  label: string;
  patterns: readonly string[];
}

export const HOST_GROUPS: readonly HostGroup[] = [
  { id: 'npm', label: 'npm registry', patterns: ['registry.npmjs.org:443', 'registry.yarnpkg.com:443'] },
  { id: 'pypi', label: 'PyPI', patterns: ['pypi.org:443', '*.pypi.org:443', 'files.pythonhosted.org:443'] },
  { id: 'github', label: 'GitHub', patterns: ['github.com:443', '*.github.com:443', '*.githubusercontent.com:443', 'ghcr.io:443'] },
  { id: 'anthropic', label: 'Anthropic API', patterns: ['anthropic.com:443', '*.anthropic.com:443'] },
  { id: 'docker', label: 'Docker Hub', patterns: ['docker.io:443', '*.docker.io:443', 'docker.com:443', '*.docker.com:443'] }
];

/** network:accessRequests: one pending request, as the popup shows it. */
export interface NetworkAccessRequestView {
  id: string;
  workspaceId: string;
  workspaceName: string;
  subject: NetworkSubject;
  /** The launched container that connected, when known. */
  containerName: string | null;
  /** `host:port`, lowercased. */
  destination: string;
  host: string;
  port: number;
  /** As the gateway resolved them; empty until a connection asks. */
  addresses: string[];
  category: NetworkCategory;
  /** The agent's reason from request_network_access; null when a connection asked first. */
  reason: string | null;
  group: HostGroup | null;
  createdAt: number;
  timeoutAt: number;
}

export type NetworkScope = 'exact' | 'group' | 'internet';

export type NetworkAccessAnswer = { allow: false } | { allow: true; duration: AccessGrantDuration; scope: NetworkScope };

export interface NetworkGrantsChange {
  workspaceId: string;
  grants: NetworkGrant[];
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function ipv4(s: string): number[] | null {
  const m = IPV4_RE.exec(s);
  if (!m) return null;
  const o = m.slice(1, 5).map(Number);
  return o.every((n) => n <= 255) ? o : null;
}

const isIpv6 = (s: string): boolean => s.includes(':') && /^[0-9a-f:.]+$/i.test(s);
export const isIpLiteral = (host: string): boolean => ipv4(host) !== null || isIpv6(host);

/** Gatekeeper's classes for an IP literal (CONTRACT.md Semantics): loopback, private, CGNAT, link-local, multicast, unspecified, reserved → local. */
function ipCategory(host: string): NetworkCategory {
  const o = ipv4(host);
  if (o) {
    const [a, b] = o;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return 'local';
    if (a === 100 && b >= 64 && b <= 127) return 'local';
    if (a === 169 && b === 254) return 'local';
    if (a === 172 && b >= 16 && b <= 31) return 'local';
    if (a === 192 && b === 168) return 'local';
    return 'internet';
  }
  const h = host.toLowerCase();
  if (h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || /^ff/.test(h)) return 'local';
  return 'internet';
}

const LOCAL_NAME_RE = /(^|\.)(localhost|local|internal|lan|home\.arpa)$/;

/** An IP literal's category, or a name's presumed one (the gateway decides from the resolved addresses). */
export function categoryOf(host: string): NetworkCategory {
  const h = host.toLowerCase();
  if (isIpLiteral(h)) return ipCategory(h);
  if (!h.includes('.') || LOCAL_NAME_RE.test(h)) return 'local';
  return 'internet';
}

export function addressCategory(addr: string): NetworkCategory {
  return ipCategory(addr.toLowerCase());
}

/** `host:port` (IPv6 in brackets) → parts; null when malformed. */
export function parseDestination(raw: unknown): { host: string; port: number } | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s || s.length > 260) return null;
  const m = /^\[([0-9a-f:.]+)\]:(\d{1,5})$/.exec(s) ?? /^([^:\s/[\]]+):(\d{1,5})$/.exec(s);
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  const host = m[1];
  if (isIpv6(host)) return { host, port };
  if (!isValidNetworkPattern(host) || host.startsWith('*.')) return null;
  return { host, port };
}

export const formatDestination = (host: string, port: number): string => (isIpv6(host) ? `[${host}]:${port}` : `${host}:${port}`);

function splitPattern(pattern: string): { host: string; port: number | null } {
  const p = pattern.toLowerCase();
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(p);
  if (v6) return { host: v6[1], port: v6[2] ? Number(v6[2]) : null };
  const colon = p.lastIndexOf(':');
  if (colon !== -1 && /^\d+$/.test(p.slice(colon + 1))) return { host: p.slice(0, colon), port: Number(p.slice(colon + 1)) };
  return { host: p, port: null };
}

function inCidr(ip: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split('/');
  const a = ipv4(ip);
  const b = ipv4(base);
  if (!a || !b) return ip === base;
  const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
  const toInt = (o: number[]) => ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (toInt(a) & mask) === (toInt(b) & mask);
}

/**
 * Whether `pattern` covers `host:port` under the gatekeeper's rules: a name or `*.domain` pattern
 * covers names only (internet addresses), an IP/CIDR pattern covers IP literals it contains.
 */
export function patternCovers(pattern: string, host: string, port: number): boolean {
  const p = splitPattern(pattern);
  if (p.port !== null && p.port !== port) return false;
  const h = host.toLowerCase();
  const patIsIp = /^[\d./]+$/.test(p.host) || isIpv6(p.host.split('/')[0]);
  if (patIsIp) return isIpLiteral(h) && inCidr(h, p.host);
  if (isIpLiteral(h)) return false;
  if (p.host.startsWith('*.')) return h.endsWith(p.host.slice(1));
  return h === p.host;
}

export function hostGroupFor(host: string): HostGroup | null {
  const h = host.toLowerCase();
  return HOST_GROUPS.find((g) => g.patterns.some((p) => patternCovers(p, h, 443))) ?? null;
}

/** What an approval writes for this request and scope; throws for a scope the request doesn't offer. */
export function grantPatterns(req: Pick<NetworkAccessRequestView, 'host' | 'port' | 'addresses' | 'category' | 'group'>, scope: NetworkScope): string[] {
  if (scope === 'internet') {
    if (req.category !== 'internet') throw new Error('The whole internet is only offered for internet destinations.');
    return [WHOLE_INTERNET];
  }
  if (scope === 'group') {
    if (!req.group || req.category !== 'internet') throw new Error('No host group covers this destination.');
    return [...req.group.patterns];
  }
  if (req.category === 'internet') return [formatDestination(req.host, req.port)];
  // A name grant never authorizes a local address (DNS rebinding rule): grant the resolved addresses.
  const addrs = req.addresses.filter((a) => addressCategory(a) === 'local');
  const list = addrs.length ? addrs : isIpLiteral(req.host) ? [req.host] : [];
  if (!list.length) throw new Error('No address to allow for this destination yet.');
  return [...new Set(list.map((a) => formatDestination(a, req.port)))];
}

export function scopeLabel(req: Pick<NetworkAccessRequestView, 'group'>, scope: NetworkScope, patterns: readonly string[]): string {
  if (scope === 'internet') return 'the whole internet';
  if (scope === 'group' && req.group) return req.group.label;
  return patterns.join(', ');
}

const subjectMatches = (s: NetworkSubject | undefined, subject: NetworkSubject): boolean => s === undefined || s === subject;

/** The permanent entry or live grant already covering this request, if any (`expiresAt` null = permanent). */
export function coveredBy(
  network: WorkspaceNetwork,
  grants: readonly NetworkGrant[],
  subject: NetworkSubject,
  host: string,
  port: number,
  category: NetworkCategory,
  now: number
): { expiresAt: number | null } | null {
  if (category === 'internet' && network[subject].internet === 'allow') return { expiresAt: null };
  if (network.allow.some((e: NetworkAllowEntry) => subjectMatches(e.subject, subject) && patternCovers(e.pattern, host, port))) return { expiresAt: null };
  let best: number | null = null;
  for (const g of grants) {
    if (g.subject !== subject || g.expiresAt <= now) continue;
    const hit = g.patterns.some((p) => (p === WHOLE_INTERNET ? category === 'internet' : patternCovers(p, host, port)));
    if (hit && (best === null || g.expiresAt > best)) best = g.expiresAt;
  }
  return best === null ? null : { expiresAt: best };
}

export function liveGrants(grants: readonly NetworkGrant[] | undefined, now: number): NetworkGrant[] {
  return (grants ?? []).filter((g) => g.expiresAt > now);
}

/** Drops malformed grants; never throws. */
export function sanitizeNetworkGrants(raw: unknown): NetworkGrant[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: NetworkGrant[] = [];
  for (const g of raw) {
    if (!g || typeof g !== 'object') continue;
    const r = g as Record<string, unknown>;
    if (typeof r.id !== 'string' || !/^[\w-]{1,64}$/.test(r.id)) continue;
    if (r.subject !== 'workspace' && r.subject !== 'containers') continue;
    if (typeof r.expiresAt !== 'number' || typeof r.grantedAt !== 'number') continue;
    const patterns = Array.isArray(r.patterns)
      ? r.patterns.filter((p): p is string => typeof p === 'string' && (p === WHOLE_INTERNET || isValidNetworkPattern(p) || /^\[[0-9a-f:.]+\](:\d+)?$/i.test(p)))
      : [];
    if (!patterns.length) continue;
    out.push({
      id: r.id,
      subject: r.subject,
      patterns,
      label: typeof r.label === 'string' ? r.label.slice(0, 200) : patterns.join(', '),
      expiresAt: r.expiresAt,
      grantedAt: r.grantedAt,
      grantedBy: typeof r.grantedBy === 'string' ? r.grantedBy : null
    });
    if (out.length >= MAX_NETWORK_GRANTS) break;
  }
  return out.length ? out : undefined;
}
