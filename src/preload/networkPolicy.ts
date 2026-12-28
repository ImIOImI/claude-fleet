// A container workspace's network policy (manifest `network`, D251/D258).
// Shared by main (state builder, IPC) and the renderer (form, PR 4).

export type InternetPolicy = 'allow' | 'ask' | 'deny';
export type LocalPolicy = 'ask' | 'deny';
export type NetworkSubject = 'workspace' | 'containers';
export type NetworkMode = 'filtered' | 'direct';
/** Require TLS egress (D284); absent in a manifest = `allow-plain`. */
export type TlsPolicy = 'allow-plain' | 'require';

/** A destination exempt from Require TLS (D290). It skips only the TLS check, never policy. */
export interface TlsExemptEntry {
  pattern: string;
  note?: string;
  /** Signed-in GitHub login, stamped by main. */
  addedBy?: string;
  addedAt: number;
}

export interface SubjectPolicy {
  internet: InternetPolicy;
  local: LocalPolicy;
  tls: TlsPolicy;
  tlsExempt: TlsExemptEntry[];
}

export interface NetworkAllowEntry {
  pattern: string;
  /** Absent = both subjects. */
  subject?: NetworkSubject;
  note?: string;
}

export interface WorkspaceNetwork {
  mode: NetworkMode;
  workspace: SubjectPolicy;
  containers: SubjectPolicy;
  allow: NetworkAllowEntry[];
}

export const DEFAULT_NETWORK: WorkspaceNetwork = Object.freeze({
  mode: 'filtered',
  workspace: Object.freeze({ internet: 'allow', local: 'deny', tls: 'allow-plain', tlsExempt: Object.freeze([]) as unknown as TlsExemptEntry[] }),
  containers: Object.freeze({ internet: 'ask', local: 'deny', tls: 'allow-plain', tlsExempt: Object.freeze([]) as unknown as TlsExemptEntry[] }),
  allow: Object.freeze([]) as unknown as NetworkAllowEntry[]
}) as WorkspaceNetwork;

const MAX_ALLOW = 200;
export const MAX_TLS_EXEMPT = 50;
const MAX_NOTE = 200;
const HOST_LABEL = '[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?';
const HOST_RE = new RegExp(`^(\\*\\.)?${HOST_LABEL}(\\.${HOST_LABEL})*$`);
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/(\d{1,2}))?$/;

function validPort(s: string): boolean {
  if (!/^\d{1,5}$/.test(s)) return false;
  const n = Number(s);
  return n >= 1 && n <= 65535;
}

function validIpv4(s: string): boolean {
  const m = IPV4_RE.exec(s);
  if (!m) return false;
  if (m.slice(1, 5).some((o) => Number(o) > 255)) return false;
  return m[6] === undefined || Number(m[6]) <= 32;
}

/** CONTRACT.md pattern grammar: `host:port`, `host`, `*.domain[:port]`, `a.b.c.d/n[:port]`. */
export function isValidNetworkPattern(raw: string): boolean {
  const p = raw.trim().toLowerCase();
  if (!p || p.length > 260) return false;
  const colon = p.lastIndexOf(':');
  const host = colon === -1 ? p : p.slice(0, colon);
  if (colon !== -1 && !validPort(p.slice(colon + 1))) return false;
  if (/^[\d./]+$/.test(host)) return validIpv4(host);
  return HOST_RE.test(host);
}

function tlsExemptEntry(raw: unknown): TlsExemptEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { pattern?: unknown; note?: unknown; addedBy?: unknown; addedAt?: unknown };
  if (typeof r.pattern !== 'string' || !isValidNetworkPattern(r.pattern)) return null;
  const out: TlsExemptEntry = { pattern: r.pattern.trim().toLowerCase(), addedAt: typeof r.addedAt === 'number' && Number.isFinite(r.addedAt) ? r.addedAt : 0 };
  if (typeof r.note === 'string' && r.note.trim()) out.note = r.note.trim().slice(0, MAX_NOTE);
  if (typeof r.addedBy === 'string' && r.addedBy.trim()) out.addedBy = r.addedBy.trim().slice(0, 100);
  return out;
}

function tlsExemptList(raw: unknown): TlsExemptEntry[] {
  const out: TlsExemptEntry[] = [];
  const seen = new Set<string>();
  for (const e of Array.isArray(raw) ? raw : []) {
    const entry = tlsExemptEntry(e);
    if (!entry || seen.has(entry.pattern)) continue;
    seen.add(entry.pattern);
    out.push(entry);
    if (out.length >= MAX_TLS_EXEMPT) break;
  }
  return out;
}

function subjectPolicy(raw: unknown, fallback: SubjectPolicy): SubjectPolicy {
  const r = (raw && typeof raw === 'object' ? raw : {}) as { internet?: unknown; local?: unknown; tls?: unknown; tlsExempt?: unknown };
  const internet = r.internet === 'allow' || r.internet === 'ask' || r.internet === 'deny' ? r.internet : fallback.internet;
  const local = r.local === 'ask' || r.local === 'deny' ? r.local : fallback.local;
  const tls = r.tls === 'require' || r.tls === 'allow-plain' ? r.tls : fallback.tls;
  return { internet, local, tls, tlsExempt: tlsExemptList(r.tlsExempt) };
}

function allowEntry(raw: unknown): NetworkAllowEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { pattern?: unknown; subject?: unknown; note?: unknown };
  if (typeof r.pattern !== 'string' || !isValidNetworkPattern(r.pattern)) return null;
  const out: NetworkAllowEntry = { pattern: r.pattern.trim().toLowerCase() };
  if (r.subject === 'workspace' || r.subject === 'containers') out.subject = r.subject;
  if (typeof r.note === 'string' && r.note.trim()) out.note = r.note.trim().slice(0, MAX_NOTE);
  return out;
}

/** Fills defaults and drops invalid fields; never throws. */
export function normalizeNetwork(raw: unknown): WorkspaceNetwork {
  const r = (raw && typeof raw === 'object' ? raw : {}) as { mode?: unknown; workspace?: unknown; containers?: unknown; allow?: unknown };
  const seen = new Set<string>();
  const allow: NetworkAllowEntry[] = [];
  for (const e of Array.isArray(r.allow) ? r.allow : []) {
    const entry = allowEntry(e);
    if (!entry) continue;
    const key = `${entry.pattern}|${entry.subject ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    allow.push(entry);
    if (allow.length >= MAX_ALLOW) break;
  }
  return {
    mode: r.mode === 'direct' ? 'direct' : 'filtered',
    workspace: subjectPolicy(r.workspace, DEFAULT_NETWORK.workspace),
    containers: subjectPolicy(r.containers, DEFAULT_NETWORK.containers),
    allow
  };
}

const SUBJECT_TITLE: Record<NetworkSubject, string> = { workspace: 'this workspace', containers: 'containers it launches' };

/** Strict form for `network:set`: invalid patterns are an error, not silently dropped. */
export function validateNetwork(raw: unknown): WorkspaceNetwork {
  const patternsOf = (list: unknown) => (Array.isArray(list) ? list : []).map((e) => (e as { pattern?: unknown })?.pattern);
  const bad = patternsOf((raw as { allow?: unknown })?.allow).filter((p) => typeof p !== 'string' || !isValidNetworkPattern(p));
  if (bad.length) throw new Error(`Invalid network pattern: ${String(bad[0])}`);
  for (const s of ['workspace', 'containers'] as const) {
    const sub = (raw as Record<string, unknown> | null)?.[s] as { tls?: unknown; tlsExempt?: unknown } | undefined;
    if (sub?.tls !== undefined && sub.tls !== 'allow-plain' && sub.tls !== 'require') throw new Error(`Invalid TLS setting for ${SUBJECT_TITLE[s]}: ${String(sub.tls)}`);
    if (sub?.tlsExempt === undefined) continue;
    if (!Array.isArray(sub.tlsExempt)) throw new Error(`Invalid plain HTTP exemptions for ${SUBJECT_TITLE[s]}`);
    const pats = patternsOf(sub.tlsExempt);
    const badEx = pats.find((p) => typeof p !== 'string' || !isValidNetworkPattern(p));
    if (badEx !== undefined) throw new Error(`Invalid exemption pattern: ${String(badEx)}`);
    const norm = (pats as string[]).map((p) => p.trim().toLowerCase());
    const dup = norm.find((p, i) => norm.indexOf(p) !== i);
    if (dup) throw new Error(`${dup} is already exempt for ${SUBJECT_TITLE[s]}.`);
    if (norm.length > MAX_TLS_EXEMPT) throw new Error(`At most ${MAX_TLS_EXEMPT} plain HTTP exemptions for ${SUBJECT_TITLE[s]}.`);
  }
  return normalizeNetwork(raw);
}

/** `host:port` of a model endpoint as a container dials it (loopback → host.docker.internal); null when unparseable. */
export function modelEndpointPattern(baseUrl: string | undefined | null): string | null {
  if (!baseUrl) return null;
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    return null;
  }
  const port = u.port || (u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '');
  const raw = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!port || !raw) return null;
  const host = raw === 'localhost' || raw === '127.0.0.1' || raw === '::1' ? 'host.docker.internal' : raw;
  return `${host}:${port}`;
}

export function networkEquals(a: WorkspaceNetwork, b: WorkspaceNetwork): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
