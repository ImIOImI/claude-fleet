// Pure rules for the network access popup and the form's Network access section.
import type { AccessGrantDuration } from '../../preload/accessRequests';
import { clockLeft } from '../../preload/accessRequests';
import { grantPatterns, type NetworkAccessRequestView, type NetworkGrant, type NetworkScope } from '../../preload/networkAccess';
import {
  MAX_TLS_EXEMPT,
  isValidNetworkPattern,
  modelEndpointPattern,
  type NetworkAllowEntry,
  type NetworkSubject,
  type SubjectPolicy,
  type TlsExemptEntry,
  type WorkspaceNetwork
} from '../../preload/networkPolicy';

export const LOCAL_WARNING_LEAD = "This is outside the container's network.";
export const LOCAL_WARNING_REST = 'Allowing it lets code here reach a machine on your local or corporate network, as you.';
export const NO_REASON = 'None given. The connection was made without asking first.';
export const FOREVER_LOCAL_TITLE = "Destinations on your computer or local network can't be allowed forever.";
export const LOCAL_WORKSPACE_NOTE = "Local workspaces run on your computer and can't be isolated.";
export const ENDPOINTS_NOTE = 'Configured model endpoints are always allowed.';
export const DIRECT_WARNING =
  'Direct gives this workspace full network access, around the gateway and every rule here. Use it only for tools that ignore proxy settings.';
export const PATTERN_HINT = 'Use host:port, *.domain[:port], or a CIDR such as 10.0.20.0/24.';

export const INTERNET_OPTIONS = [
  { value: 'allow', label: 'Allow' },
  { value: 'ask', label: 'Ask' },
  { value: 'deny', label: 'Deny' }
] as const;
export const TLS_OPTIONS = [
  { value: 'allow-plain', label: 'Allow plain' },
  { value: 'require', label: 'Require TLS' }
] as const;
export const TLS_HINT = "Require TLS refuses http:// and tunnels that don't start a TLS handshake. Your own containers and claude-fleet's endpoints are unaffected.";
export const TLS_EXEMPT_HINT = 'Exempt destinations may use plain HTTP even when Require TLS is on. They still need to be allowed above.';
export const MODEL_ENDPOINT_ROW = 'Model endpoint (automatic)';
export const PLAIN_ALLOWED = 'plain HTTP allowed';

export const LOCAL_OPTIONS = [
  { value: 'ask', label: 'Ask' },
  { value: 'deny', label: 'Deny' }
] as const;

export function defaultDuration(req: Pick<NetworkAccessRequestView, 'category'>): AccessGrantDuration {
  return req.category === 'local' ? '15m' : '1h';
}

export function categoryBadge(req: Pick<NetworkAccessRequestView, 'category'>): string {
  return req.category === 'local' ? 'your network' : 'internet';
}

/** "HTTPS · 151.101.0.223 · internet" under the destination. */
export function destinationDetail(req: Pick<NetworkAccessRequestView, 'port' | 'addresses' | 'category'>): string {
  const proto = req.port === 443 ? 'HTTPS' : req.port === 80 ? 'HTTP' : 'TCP';
  const where = req.category === 'local' ? 'your computer or local network' : 'internet';
  const addrs = req.addresses.length ? req.addresses.slice(0, 3).join(', ') + (req.addresses.length > 3 ? ` +${req.addresses.length - 3}` : '') : 'not resolved yet';
  return `${proto} · ${addrs} · ${where}`;
}

export interface ScopeOption {
  value: NetworkScope;
  label: string;
  hint: string | null;
}

/** The scope radio: exact always; a host group and the whole internet for internet destinations. */
export function scopeOptions(req: Pick<NetworkAccessRequestView, 'host' | 'port' | 'addresses' | 'category' | 'group'>): ScopeOption[] {
  let exact: string;
  try {
    exact = grantPatterns(req, 'exact').join(', ');
  } catch {
    exact = `${req.host}:${req.port}`;
  }
  const out: ScopeOption[] = [{ value: 'exact', label: exact, hint: req.category === 'local' ? 'this address and port only' : null }];
  if (req.category !== 'internet') return out;
  if (req.group) out.push({ value: 'group', label: req.group.patterns.map((p) => p.replace(/:443$/, '')).join(', '), hint: `${req.group.label} host group` });
  out.push({ value: 'internet', label: 'the whole internet', hint: 'public addresses only' });
  return out;
}

export function waitsLine(timeoutAt: number, now: number): string {
  return `The connection waits ${clockLeft(timeoutAt, now)} more`;
}

export const subjectLabel = (s: NetworkSubject | undefined): string => (s === 'workspace' ? 'workspace' : s === 'containers' ? 'containers' : 'workspace + containers');

/** Why `input` can't be added as an allowed destination, or null. */
export function allowPatternError(input: string, subject: NetworkSubject | undefined, allow: readonly NetworkAllowEntry[]): string | null {
  const p = input.trim().toLowerCase();
  if (!p) return 'Enter a destination.';
  if (!isValidNetworkPattern(p)) return PATTERN_HINT;
  if (allow.some((e) => e.pattern === p && e.subject === subject)) return `${p} is already allowed.`;
  if (allow.length >= 200) return 'At most 200 allowed destinations.';
  return null;
}


/** The browser status line for a workspace behind the gateway: the workspace subject's policy, as the form names it. */
export function browserPolicyLine(net: Pick<WorkspaceNetwork, 'mode' | 'workspace' | 'allow'>, grants: readonly Pick<NetworkGrant, 'subject' | 'expiresAt'>[], now: number): string {
  if (net.mode === 'direct') return 'network: direct (not filtered)';
  const n = net.allow.filter((e) => e.subject !== 'containers').length + grants.filter((g) => g.subject === 'workspace' && g.expiresAt > now).length;
  return `network policy: internet ${net.workspace.internet} · local ${net.workspace.local} · ${n} allowed ${n === 1 ? 'destination' : 'destinations'}`;
}

/** "Model endpoint 10.0.20.10:11434 stays reachable over plain HTTP." for an http:// endpoint; null otherwise. */
export function modelEndpointTlsNote(baseUrl: string | undefined | null): string | null {
  if (!baseUrl || !/^http:\/\//i.test(baseUrl)) return null;
  const p = modelEndpointPattern(baseUrl);
  return p ? `Model endpoint ${p} stays reachable over plain HTTP.` : null;
}

export interface TlsExemptRow {
  pattern: string;
  /** Model endpoint rows can't be removed (D285). */
  automatic: boolean;
  detail: string;
}

/** Every exemption the subject has: the model endpoint first (read-only), then the user's. */
export function tlsExemptRows(policy: Pick<SubjectPolicy, 'tls' | 'tlsExempt'>, endpointBaseUrl: string | undefined | null): TlsExemptRow[] {
  const plain = policy.tls === 'require' ? ` · ${PLAIN_ALLOWED}` : '';
  const auto = modelEndpointPattern(endpointBaseUrl);
  const rows: TlsExemptRow[] = auto ? [{ pattern: auto, automatic: true, detail: `${MODEL_ENDPOINT_ROW}${plain}` }] : [];
  for (const e of policy.tlsExempt) {
    if (e.pattern === auto) continue;
    const parts = [e.note, e.addedBy ? `added by ${e.addedBy}` : null].filter(Boolean).join(' · ');
    rows.push({ pattern: e.pattern, automatic: false, detail: `${parts}${parts ? plain : plain.replace(/^ · /, '')}` });
  }
  return rows;
}

/** Why `input` can't be added as a plain HTTP exemption, or null. */
export function tlsExemptError(input: string, list: readonly TlsExemptEntry[], endpointBaseUrl?: string | null): string | null {
  const p = input.trim().toLowerCase();
  if (!p) return 'Enter a destination.';
  if (!isValidNetworkPattern(p)) return PATTERN_HINT;
  if (p === modelEndpointPattern(endpointBaseUrl)) return `${p} is the model endpoint; it's exempt automatically.`;
  if (list.some((e) => e.pattern === p)) return `${p} is already exempt.`;
  if (list.length >= MAX_TLS_EXEMPT) return `At most ${MAX_TLS_EXEMPT} exemptions.`;
  return null;
}
