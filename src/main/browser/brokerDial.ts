// Upstream connections for a workspace's browser proxy: broker DIAL {host}
// from inside the container, scoped to the workspace's owned networks, or,
// behind the network gateway, a DIAL to the gateway's proxy listener (D259).

import type { Duplex } from 'node:stream';
import { BrokerClient, type DialTarget } from '../broker.js';
import { brokerChannelDuplex } from '../portforward.js';
import { computeDialScope, type DialScope } from './dialScope.js';
import type { BrokerEndpoint } from '../docker.js';
import type { AttachmentFact, NetworkFact } from './dialScope.js';
import type { ParentProxy } from './proxy.js';
import { hostCidr, selectUpstream, type GatewayRoute } from './upstream.js';

const SCOPE_TTL_MS = 10_000;
const FEATURE_TTL_MS = 60_000;

export interface BrokerDialDeps {
  endpoint(workspaceId: string): Promise<BrokerEndpoint>;
  networkFacts(workspaceId: string): Promise<{ attachments: AttachmentFact[]; networks: NetworkFact[] }>;
  assertSupported(workspaceId: string): Promise<void>;
  /** The gateway's address on `ws-<id>` when the workspace is behind it; absent: never. */
  gatewayRoute?(workspaceId: string): Promise<GatewayRoute>;
  makeClient?(endpoint: BrokerEndpoint): BrokerClient;
  now?(): number;
}

export class BrokerDialer {
  private readonly scopes = new Map<string, { at: number; scope: Promise<DialScope> }>();
  private readonly verified = new Map<string, number>();
  private readonly gateways = new Map<string, { at: number; route: Promise<GatewayRoute> }>();

  constructor(private readonly deps: BrokerDialDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Unknown network facts narrow the scope to loopback and public addresses. */
  scope(workspaceId: string): Promise<DialScope> {
    const hit = this.scopes.get(workspaceId);
    if (hit && this.now() - hit.at < SCOPE_TTL_MS) return hit.scope;
    const scope = this.deps
      .networkFacts(workspaceId)
      .then(({ attachments, networks }) => computeDialScope(workspaceId, attachments, networks))
      .catch(() => ({ allow: [], deny: [] }));
    this.scopes.set(workspaceId, { at: this.now(), scope });
    return scope;
  }

  /** An old broker ignores `host` and would dial its own loopback, so the feature is re-checked periodically. */
  private async ensureSupported(workspaceId: string): Promise<void> {
    const at = this.verified.get(workspaceId);
    if (at !== undefined && this.now() - at < FEATURE_TTL_MS) return;
    await this.deps.assertSupported(workspaceId);
    this.verified.set(workspaceId, this.now());
  }

  /** A failed lookup isn't cached, so the next request retries it. */
  gatewayRoute(workspaceId: string): Promise<GatewayRoute> {
    if (!this.deps.gatewayRoute) return Promise.resolve(null);
    const hit = this.gateways.get(workspaceId);
    if (hit && this.now() - hit.at < SCOPE_TTL_MS) return hit.route;
    const route = this.deps.gatewayRoute(workspaceId);
    this.gateways.set(workspaceId, { at: this.now(), route });
    route.catch(() => this.gateways.delete(workspaceId));
    return route;
  }

  /** The gateway as a parent proxy for `host`, or null to dial `host` directly. */
  async parent(workspaceId: string, host: string): Promise<ParentProxy | null> {
    const up = selectUpstream(host, await this.gatewayRoute(workspaceId));
    if (up.kind === 'direct') return null;
    if (up.kind === 'link') return { label: 'the network gateway', dial: () => this.dialTarget(workspaceId, up.port, undefined) };
    return {
      label: 'the network gateway',
      dial: () => this.dialTarget(workspaceId, up.port, { host: up.address, allow: [hostCidr(up.address)], deny: [] })
    };
  }

  async dial(workspaceId: string, host: string, port: number): Promise<Duplex> {
    const { allow, deny } = await this.scope(workspaceId);
    return this.dialTarget(workspaceId, port, { host, allow, deny });
  }

  /** No `target`: the broker dials its own loopback. */
  private async dialTarget(workspaceId: string, port: number, target: DialTarget | undefined): Promise<Duplex> {
    await this.ensureSupported(workspaceId);
    const endpoint = await this.deps.endpoint(workspaceId);
    const client = this.deps.makeClient?.(endpoint) ?? new BrokerClient(endpoint);
    try {
      await client.ready();
      const resp = await client.dial(1, port, target);
      if (!resp.ok) throw new Error(resp.error || 'refused');
    } catch (err) {
      client.close();
      throw err;
    }
    return brokerChannelDuplex(client, 1);
  }

  forget(workspaceId: string): void {
    this.scopes.delete(workspaceId);
    this.verified.delete(workspaceId);
    this.gateways.delete(workspaceId);
  }
}
