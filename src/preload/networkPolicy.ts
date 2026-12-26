// A container workspace's network policy (manifest `network`, D251/D258).
// Shared by main (state builder, IPC) and the renderer (form, PR 4).

export type InternetPolicy = 'allow' | 'ask' | 'deny';
export type LocalPolicy = 'ask' | 'deny';
export type NetworkSubject = 'workspace' | 'containers';
export type NetworkMode = 'filtered' | 'direct';

export interface SubjectPolicy {
  internet: InternetPolicy;
  local: LocalPolicy;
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
  workspace: Object.freeze({ internet: 'allow', local: 'deny' }),
  containers: Object.freeze({ internet: 'ask', local: 'deny' }),
  allow: Object.freeze([]) as unknown as NetworkAllowEntry[]
}) as WorkspaceNetwork;

const MAX_ALLOW = 200;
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

function subjectPolicy(raw: unknown, fallback: SubjectPolicy): SubjectPolicy {
  const r = (raw && typeof raw === 'object' ? raw : {}) as { internet?: unknown; local?: unknown };
  const internet = r.internet === 'allow' || r.internet === 'ask' || r.internet === 'deny' ? r.internet : fallback.internet;
  const local = r.local === 'ask' || r.local === 'deny' ? r.local : fallback.local;
  return { internet, local };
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

/** Strict form for `network:set`: invalid patterns are an error, not silently dropped. */
export function validateNetwork(raw: unknown): WorkspaceNetwork {
  const bad = (Array.isArray((raw as { allow?: unknown })?.allow) ? (raw as { allow: unknown[] }).allow : [])
    .map((e) => (e as { pattern?: unknown })?.pattern)
    .filter((p) => typeof p !== 'string' || !isValidNetworkPattern(p));
  if (bad.length) throw new Error(`Invalid network pattern: ${String(bad[0])}`);
  return normalizeNetwork(raw);
}

export function networkEquals(a: WorkspaceNetwork, b: WorkspaceNetwork): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
