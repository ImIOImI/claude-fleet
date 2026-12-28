// Network access requests (D253/D254): a gatekeeper ask or a
// request_network_access call becomes a popup; Allow writes a grant (temporary
// in manifest `networkGrants`, Forever in `network.allow`) that the next state
// push carries; Deny is remembered for DENY_MEMORY_MS. Built on the request
// queue and grant timers GitHub access requests use (D260).

import { randomUUID } from 'node:crypto';
import { ACCESS_GRANT_DURATIONS, isAccessGrantDuration, type AccessGrantDuration } from '../../preload/accessRequests.js';
import {
  MAX_NETWORK_GRANTS,
  WHOLE_INTERNET,
  categoryOf,
  coveredBy,
  formatDestination,
  grantPatterns,
  hostGroupFor,
  isIpLiteral,
  liveGrants,
  parseDestination,
  scopeLabel,
  type NetworkAccessAnswer,
  type NetworkAccessRequestView,
  type NetworkCategory,
  type NetworkGrant,
  type NetworkScope
} from '../../preload/networkAccess.js';
import { normalizeNetwork, type NetworkSubject, type WorkspaceNetwork } from '../../preload/networkPolicy.js';
import { GrantTimers } from '../access/grantTimers.js';
import { AccessRequestQueue, accessKey, defaultSetTimer, type Pending as QueuePending, type SetTimer } from '../access/requestQueue.js';
import type { AskEvent } from './control.js';

/** Matches the gatekeeper's hold. */
export const NETWORK_ASK_TIMEOUT_MS = 120_000;
export const NETWORK_DENY_MEMORY_MS = 10 * 60_000;
/** Destinations one workspace may have waiting at once; more go unanswered (the gateway times them out). */
export const MAX_NETWORK_PENDING_PER_WORKSPACE = 5;
const MAX_REASON_CHARS = 300;
const MAX_ALLOW = 200;

export const MSG_NETWORK_NOT_CONTAINER = 'claude-fleet: network access requests are only available in container workspaces.';
export const msgNetworkDenied = (dest: string): string => `claude-fleet: you denied access to ${dest}.`;
export const msgNetworkNoAnswer = (dest: string): string => `claude-fleet: no answer in the app for ${dest} within 2 min.`;
const who = (s: NetworkSubject): string => (s === 'containers' ? 'containers this workspace launches' : 'this workspace');
export const msgNetworkPolicyDeny = (dest: string, subject: NetworkSubject): string =>
  `claude-fleet: ${dest} isn't allowed for ${who(subject)}, and its policy doesn't ask for more. Change it under Edit workspace → Network access.`;
export const msgNetworkLocalName = (dest: string): string =>
  `claude-fleet: ${dest} is on your computer or local network. Ask with its IP address and port, or connect to it and answer the popup.`;
export const msgNetworkTooMany = (dest: string): string =>
  `claude-fleet: not asking for ${dest}: this workspace already has ${MAX_NETWORK_PENDING_PER_WORKSPACE} network access requests waiting in the app.`;

export interface NetworkRequestWorkspace {
  id: string;
  kind: string;
  name: string;
  network?: WorkspaceNetwork;
  networkGrants?: NetworkGrant[];
}

export interface NetworkAuditEntry {
  workspaceId: string;
  destination: string;
  subject: NetworkSubject;
  outcome: 'requested' | 'joined' | 'approved' | 'denied' | 'timed-out' | 'refused' | 'expired' | 'revoked';
  category?: NetworkCategory;
  duration?: AccessGrantDuration;
  patterns?: string[];
  reason?: string;
  login?: string;
  expiresAt?: number;
  by?: 'user' | 'policy' | 'timer' | 'gateway';
  source?: 'agent' | 'connection';
  code?: string;
}

export interface NetworkAccessDeps {
  readWorkspace(id: string): Promise<NetworkRequestWorkspace | null>;
  listWorkspaces(): Promise<NetworkRequestWorkspace[]>;
  /** Read-modify-write of `network` and `networkGrants` under the manifest lock; null when the workspace is gone or isn't a container. */
  update(
    id: string,
    fn: (w: NetworkRequestWorkspace) => { network: WorkspaceNetwork | undefined; networkGrants: NetworkGrant[] | undefined }
  ): Promise<NetworkRequestWorkspace | null>;
  login(): Promise<string | null>;
  /** Grants or policy changed: push gateway state and tell the renderer. */
  changed(workspaceId: string, w: NetworkRequestWorkspace, networkChanged: boolean): void;
  onPendingChanged(pending: NetworkAccessRequestView[]): void;
  onNewRequest?(req: NetworkAccessRequestView): void;
  log(e: NetworkAuditEntry): void;
  now?: () => number;
  newId?: () => string;
  setTimer?: SetTimer;
}

/** What a waiter gets: the decision, the grant's expiry (null = permanent), a refusal message. */
export type NetworkAskResult =
  | { decision: 'allow'; expiresAt: number | null }
  | { decision: 'deny'; message: string }
  | { decision: 'timeout'; message: string };

export type NetworkToolResult = { granted: true; expiresAt: number | null } | { granted: false; message: string };

type Pending = QueuePending<NetworkAccessRequestView, NetworkAskResult>;

const clip = (v: unknown, n: number): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);
  return s || null;
};
const keyOf = (ws: string, subject: NetworkSubject, dest: string): string => accessKey(ws, `${subject}\n${dest}`);
const toTool = (r: NetworkAskResult): NetworkToolResult => (r.decision === 'allow' ? { granted: true, expiresAt: r.expiresAt } : { granted: false, message: r.message });

export class NetworkAccessRequests {
  private readonly queue: AccessRequestQueue<NetworkAccessRequestView, NetworkAskResult>;
  private readonly timers: GrantTimers;
  /** Gatekeeper ask id → queue key, to drop a request the gateway settled itself. */
  private readonly askKeys = new Map<string, string>();
  /** Queue key → gatekeeper ask ids waiting on it, and whether an agent call waits too. */
  private readonly waiting = new Map<string, { asks: Set<string>; agents: number }>();
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: NetworkAccessDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
    const setTimer = deps.setTimer ?? defaultSetTimer;
    this.timers = new GrantTimers(setTimer, this.now);
    this.queue = new AccessRequestQueue({
      now: this.now,
      setTimer,
      copy: (v) => ({ ...v, addresses: [...v.addresses], group: v.group ? { ...v.group, patterns: [...v.group.patterns] } : null }),
      onChanged: (list) => deps.onPendingChanged(list)
    });
  }

  pending(): NetworkAccessRequestView[] {
    return this.queue.views();
  }

  /** The gateway's AskHandler: null leaves the ask to the gateway's own timeout. */
  async fromGateway(ask: AskEvent): Promise<'allow' | 'deny' | null> {
    const ws = await this.deps.readWorkspace(ask.workspaceId);
    const dest = parseDestination(ask.destination);
    if (!ws || ws.kind !== 'container' || !dest) return 'deny';
    const destination = formatDestination(dest.host, dest.port);
    const subject = ask.subject;
    const key = keyOf(ws.id, subject, destination);
    const addresses = (ask.addresses ?? []).filter((a) => typeof a === 'string' && isIpLiteral(a)).slice(0, 16);
    const category: NetworkCategory = ask.category === 'local' ? 'local' : 'internet';
    if (this.queue.recentlyDenied(key)) return 'deny';
    const r = await this.enter(ws, key, { subject, host: dest.host, port: dest.port, destination, addresses, category, reason: null, askId: ask.askId });
    if (!r) return null;
    return r.decision === 'allow' ? 'allow' : r.decision === 'deny' ? 'deny' : null;
  }

  /** request_network_access. */
  async request(callerId: string, params: { destination?: unknown; for?: unknown; reason?: unknown }): Promise<NetworkToolResult> {
    const ws = await this.deps.readWorkspace(callerId);
    if (!ws || ws.kind !== 'container') return { granted: false, message: MSG_NETWORK_NOT_CONTAINER };
    const dest = parseDestination(params.destination);
    if (!dest) return { granted: false, message: `claude-fleet: not a host:port: ${clip(String(params.destination ?? ''), 120) ?? ''}` };
    const subject: NetworkSubject = params.for === 'containers' ? 'containers' : 'workspace';
    const destination = formatDestination(dest.host, dest.port);
    const reason = clip(params.reason, MAX_REASON_CHARS);
    const category = categoryOf(dest.host);
    const network = normalizeNetwork(ws.network);
    const covered = coveredBy(network, ws.networkGrants ?? [], subject, dest.host, dest.port, category, this.now());
    if (covered) return { granted: true, expiresAt: covered.expiresAt };
    const key = keyOf(ws.id, subject, destination);
    const base = { workspaceId: ws.id, destination, subject, category, source: 'agent' as const };
    if (this.queue.recentlyDenied(key)) {
      this.log({ ...base, outcome: 'refused', code: 'recently-denied' });
      return { granted: false, message: msgNetworkDenied(destination) };
    }
    if (network[subject][category] === 'deny') {
      this.log({ ...base, outcome: 'refused', code: 'policy-deny', by: 'policy' });
      return { granted: false, message: msgNetworkPolicyDeny(destination, subject) };
    }
    if (category === 'local' && !isIpLiteral(dest.host)) {
      this.log({ ...base, outcome: 'refused', code: 'local-name' });
      return { granted: false, message: msgNetworkLocalName(destination) };
    }
    const addresses = isIpLiteral(dest.host) ? [dest.host] : [];
    const r = await this.enter(ws, key, { subject, host: dest.host, port: dest.port, destination, addresses, category, reason, askId: null });
    return r ? toTool(r) : { granted: false, message: msgNetworkTooMany(destination) };
  }

  /** The gateway settled an ask itself (timeout, or a state push covered it): drop it; close the popup when nothing else waits. */
  gatewaySettled(askId: string, decision: 'allow' | 'deny' | 'timeout'): void {
    const key = this.askKeys.get(askId);
    if (!key) return;
    this.askKeys.delete(askId);
    const w = this.waiting.get(key);
    if (!w) return;
    w.asks.delete(askId);
    const p = this.queue.get(key);
    if (!p || w.asks.size > 0 || w.agents > 0 || p.answering) return;
    const { workspaceId, destination, subject, category } = p.view;
    if (decision === 'allow') this.settle(key, { decision: 'allow', expiresAt: null }, p);
    else {
      this.log({ workspaceId, destination, subject, category, outcome: decision === 'timeout' ? 'timed-out' : 'denied', by: 'gateway' });
      this.settle(key, { decision, message: decision === 'timeout' ? msgNetworkNoAnswer(destination) : msgNetworkDenied(destination) } as NetworkAskResult, p);
    }
  }

  private async enter(
    ws: NetworkRequestWorkspace,
    key: string,
    o: { subject: NetworkSubject; host: string; port: number; destination: string; addresses: string[]; category: NetworkCategory; reason: string | null; askId: string | null }
  ): Promise<NetworkAskResult | null> {
    const base = { workspaceId: ws.id, destination: o.destination, subject: o.subject, category: o.category, source: o.askId ? ('connection' as const) : ('agent' as const) };
    const track = () => {
      const w = this.waiting.get(key) ?? { asks: new Set<string>(), agents: 0 };
      if (o.askId) {
        w.asks.add(o.askId);
        this.askKeys.set(o.askId, key);
      } else w.agents++;
      this.waiting.set(key, w);
    };
    const joined = this.queue.get(key);
    if (joined) {
      const v = joined.view;
      if (!v.reason && o.reason) v.reason = o.reason;
      if (o.addresses.length && (!v.addresses.length || o.askId)) {
        v.addresses = o.addresses;
        v.category = o.category;
      }
      track();
      this.log({ ...base, outcome: 'joined', ...(o.reason ? { reason: o.reason } : {}) });
      this.queue.changed();
      return this.queue.join(joined);
    }
    if (this.queue.pendingFor(ws.id) >= MAX_NETWORK_PENDING_PER_WORKSPACE) {
      this.log({ ...base, outcome: 'refused', code: 'too-many-pending' });
      return null;
    }
    const now = this.now();
    const view: NetworkAccessRequestView = {
      id: this.newId(),
      workspaceId: ws.id,
      workspaceName: ws.name,
      subject: o.subject,
      containerName: null,
      destination: o.destination,
      host: o.host,
      port: o.port,
      addresses: o.addresses,
      category: o.category,
      reason: o.reason,
      group: hostGroupFor(o.host),
      createdAt: now,
      timeoutAt: now + NETWORK_ASK_TIMEOUT_MS
    };
    track();
    const result = this.queue.open(key, view, NETWORK_ASK_TIMEOUT_MS, (k, p) => this.timeOut(k, p));
    this.log({ ...base, outcome: 'requested', ...(o.reason ? { reason: o.reason } : {}) });
    this.queue.changed();
    try {
      this.deps.onNewRequest?.({ ...view });
    } catch {
      /* a notification never fails a request */
    }
    return result;
  }

  private timeOut(key: string, p: Pending): void {
    const { workspaceId, destination, subject, category } = p.view;
    this.log({ workspaceId, destination, subject, category, outcome: 'timed-out' });
    this.settle(key, { decision: 'timeout', message: msgNetworkNoAnswer(destination) }, p);
  }

  /** The user's answer from the popup; throws when the request isn't waiting or the answer is malformed. */
  async answer(requestId: string, raw: unknown): Promise<void> {
    const entry = this.queue.find(requestId);
    if (!entry) throw new Error('This request is no longer waiting.');
    const [key, p] = entry;
    const answer = validateNetworkAnswer(raw, p.view);
    await this.queue.answering(key, p, () => this.apply(key, p, answer), () => this.timeOut(key, p));
  }

  private async apply(key: string, p: Pending, answer: NetworkAccessAnswer): Promise<void> {
    const { workspaceId, destination, subject, category } = p.view;
    const login = (await this.deps.login().catch(() => null)) ?? undefined;
    const base = { workspaceId, destination, subject, category, login, by: 'user' as const };
    if (!answer.allow) {
      this.queue.deny(key, NETWORK_DENY_MEMORY_MS);
      this.log({ ...base, outcome: 'denied' });
      this.settle(key, { decision: 'deny', message: msgNetworkDenied(destination) }, p);
      return;
    }
    const patterns = grantPatterns(p.view, answer.scope);
    const ms = ACCESS_GRANT_DURATIONS.find((d) => d.value === answer.duration)!.ms;
    const now = this.now();
    const label = scopeLabel(p.view, answer.scope, patterns);
    const grant: NetworkGrant | null =
      ms === null ? null : { id: this.newId(), subject, patterns, label, expiresAt: now + ms, grantedAt: now, grantedBy: login ?? null };
    const next = await this.deps.update(workspaceId, (w) => {
      const network = normalizeNetwork(w.network);
      const grants = liveGrants(w.networkGrants, now);
      if (grant) {
        if (grants.length >= MAX_NETWORK_GRANTS) throw new Error(`This workspace already has ${MAX_NETWORK_GRANTS} temporary network grants.`);
        return { network: w.network, networkGrants: [grant, ...grants] };
      }
      if (patterns[0] === WHOLE_INTERNET) return { network: { ...network, [subject]: { ...network[subject], internet: 'allow' } }, networkGrants: grants.length ? grants : undefined };
      const note = login ? `approved by ${login}` : 'approved in the app';
      const have = new Set(network.allow.map((e) => `${e.pattern}|${e.subject ?? ''}`));
      const added = patterns.filter((pt) => !have.has(`${pt}|${subject}`)).map((pattern) => ({ pattern, subject, note }));
      if (network.allow.length + added.length > MAX_ALLOW) throw new Error(`This workspace already has ${MAX_ALLOW} allowed destinations.`);
      return { network: { ...network, allow: [...network.allow, ...added] }, networkGrants: grants.length ? grants : undefined };
    });
    if (!next) {
      this.settle(key, { decision: 'deny', message: MSG_NETWORK_NOT_CONTAINER }, p);
      return;
    }
    if (grant) this.schedule(workspaceId, grant);
    this.log({ ...base, outcome: 'approved', duration: answer.duration, patterns, ...(grant ? { expiresAt: grant.expiresAt } : {}) });
    this.changed(workspaceId, next, grant === null);
    this.settle(key, { decision: 'allow', expiresAt: grant ? grant.expiresAt : null }, p);
  }

  /** Schedule expiry for every stored grant; overdue ones expire now. */
  async restore(): Promise<void> {
    for (const w of await this.deps.listWorkspaces()) {
      for (const g of w.networkGrants ?? []) {
        if (g.expiresAt <= this.now()) await this.removeGrant(w.id, g.id, 'expired');
        else this.schedule(w.id, g);
      }
    }
  }

  async grants(workspaceId: string): Promise<NetworkGrant[]> {
    const w = await this.deps.readWorkspace(workspaceId);
    return w && w.kind === 'container' ? liveGrants(w.networkGrants, this.now()) : [];
  }

  /** The form's × on a temporary grant. */
  revokeGrant(workspaceId: string, grantId: string): Promise<void> {
    return this.removeGrant(workspaceId, grantId, 'revoked');
  }

  forgetWorkspace(workspaceId: string): void {
    this.queue.forgetWorkspace(workspaceId, { decision: 'deny', message: MSG_NETWORK_NOT_CONTAINER });
    this.timers.forgetWorkspace(workspaceId);
  }

  private schedule(workspaceId: string, g: NetworkGrant): void {
    this.timers.schedule(workspaceId, g.id, g.expiresAt, () => void this.removeGrant(workspaceId, g.id, 'expired'));
  }

  private async removeGrant(workspaceId: string, grantId: string, outcome: 'expired' | 'revoked'): Promise<void> {
    this.timers.cancel(workspaceId, grantId);
    let removed: NetworkGrant | undefined;
    const next = await this.deps.update(workspaceId, (w) => {
      removed = w.networkGrants?.find((g) => g.id === grantId);
      const rest = (w.networkGrants ?? []).filter((g) => g.id !== grantId);
      return { network: w.network, networkGrants: rest.length ? rest : undefined };
    });
    const g = removed as NetworkGrant | undefined;
    if (!g || !next) return;
    const login = outcome === 'revoked' ? ((await this.deps.login().catch(() => null)) ?? undefined) : (g.grantedBy ?? undefined);
    this.log({
      workspaceId, destination: g.label, subject: g.subject, outcome, patterns: g.patterns, expiresAt: g.expiresAt,
      by: outcome === 'revoked' ? 'user' : 'timer', ...(login ? { login } : {})
    });
    this.changed(workspaceId, next, false);
  }

  private changed(workspaceId: string, w: NetworkRequestWorkspace, networkChanged: boolean): void {
    try {
      this.deps.changed(workspaceId, w, networkChanged);
    } catch {
      /* a listener never fails a request */
    }
  }

  private settle(key: string, r: NetworkAskResult, expect: Pending): void {
    if (this.queue.get(key) !== expect) return;
    const w = this.waiting.get(key);
    for (const id of w?.asks ?? []) this.askKeys.delete(id);
    this.waiting.delete(key);
    this.queue.settle(key, r, expect);
  }

  private log(e: NetworkAuditEntry): void {
    try {
      this.deps.log(e);
    } catch {
      /* logging never fails a request */
    }
  }
}

export function validateNetworkAnswer(raw: unknown, view: Pick<NetworkAccessRequestView, 'category' | 'group'>): NetworkAccessAnswer {
  const a = raw as Record<string, unknown> | null;
  if (!a || typeof a !== 'object') throw new Error('Malformed answer');
  if (a.allow === false) return { allow: false };
  if (a.allow !== true) throw new Error('Malformed answer');
  if (!isAccessGrantDuration(a.duration)) throw new Error('Unknown duration');
  const scope = a.scope as NetworkScope;
  if (scope !== 'exact' && scope !== 'group' && scope !== 'internet') throw new Error('Unknown scope');
  if (view.category === 'local') {
    if (a.duration === 'forever') throw new Error('Destinations on your computer or local network can’t be allowed forever.');
    if (scope !== 'exact') throw new Error('Only the exact address can be allowed for a local destination.');
  }
  if (scope === 'group' && !view.group) throw new Error('No host group covers this destination.');
  return { allow: true, duration: a.duration, scope };
}

