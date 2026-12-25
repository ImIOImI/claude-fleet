// Upstream connections for a workspace's browser proxy: broker DIAL {host}
// from inside the container, scoped to the workspace's owned networks.

import type { Duplex } from 'node:stream';
import { BrokerClient, type DialTarget } from '../broker.js';
import { brokerChannelDuplex } from '../portforward.js';
import { computeDialScope, type DialScope } from './dialScope.js';
import type { BrokerEndpoint } from '../docker.js';
import type { AttachmentFact, NetworkFact } from './dialScope.js';

const SCOPE_TTL_MS = 10_000;
const FEATURE_TTL_MS = 60_000;

export interface BrokerDialDeps {
  endpoint(workspaceId: string): Promise<BrokerEndpoint>;
  networkFacts(workspaceId: string): Promise<{ attachments: AttachmentFact[]; networks: NetworkFact[] }>;
  assertSupported(workspaceId: string): Promise<void>;
  makeClient?(endpoint: BrokerEndpoint): BrokerClient;
  now?(): number;
}

export class BrokerDialer {
  private readonly scopes = new Map<string, { at: number; scope: Promise<DialScope> }>();
  private readonly verified = new Map<string, number>();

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

  async dial(workspaceId: string, host: string, port: number): Promise<Duplex> {
    await this.ensureSupported(workspaceId);
    const { allow, deny } = await this.scope(workspaceId);
    const target: DialTarget = { host, allow, deny };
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
  }
}
