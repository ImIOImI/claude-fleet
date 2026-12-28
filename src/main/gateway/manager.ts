// Gateway orchestration: lifecycle, network attachment, state push, events.
// Electron-free; `index.ts` supplies the real dependencies.

import { normalizeNetwork, type WorkspaceNetwork } from '../../preload/networkPolicy.js';
import { AskRouter, denyingAskHandler, type AskHandler, type AskSettledListener } from './asks.js';
import type { NetworkGrant } from '../../preload/networkAccess.js';
import {
  BROKER_SNI_PORT,
  CONTROL_CONTAINER_PORT,
  GATEWAY_CONTAINER,
  GATEWAY_IMAGE,
  LINK_CONTRACT,
  LINK_LABEL,
  LINK_PORT,
  PROXY_PORT,
  backNetworkName,
  wsNetworkName
} from './constants.js';
import { GatekeeperClient, subscribeEvents, type EventsSubscription, type GatekeeperEvent, type GatekeeperHealth } from './control.js';
import { gatewayWorkspaceEnv, linkedWorkspaceEnv } from './containerEnv.js';
import { tlsAuditRow } from './audit.js';
import type { AccessAuditRow } from '../access/audit.js';
import { ensureGatewayContainer, ensureGatewayImage, type GatewayDocker } from './lifecycle.js';
import {
  attachGateway,
  containerIpOn,
  ensureBackNetwork,
  ensureWorkspaceGatewayNetwork,
  reconnectGatewayWithAliases,
  removeWorkspaceGatewayNetworks,
  setDirectEgress,
  type InspectedNetwork
} from './networks.js';
import { Debouncer, aliasesDiffer, deriveServices, gatewayAliases, type OwnedContainerInfo, type Timers } from './services.js';
import { StatePusher } from './pusher.js';
import { buildGatewayState, dockerHostDenyCidrs, endpointPatterns, grantFacts, type GatewayState, type WorkspaceFacts } from './state.js';

export interface GatewayWorkspaceRef {
  id: string;
  network?: WorkspaceNetwork;
  dockerEnabled?: boolean;
  /** The model endpoint's base URL as the container sees it. */
  endpointBaseUrl?: string;
  /** Temporary grants from approved network access requests (manifest `networkGrants`). */
  grants?: NetworkGrant[];
}

export type GatewayLogLevel = 'error' | 'warn' | 'info';

export interface GatewayManagerDeps {
  docker: GatewayDocker;
  windows: boolean;
  linux: boolean;
  uid: number;
  gid: number;
  runDir: string;
  tlsDir: string;
  image?: string;
  /** Container workspaces on this Docker backend. */
  listWorkspaces(): Promise<GatewayWorkspaceRef[]>;
  workspaceContainer(id: string): Promise<{ id: string; name?: string; networks: Record<string, unknown> | null; labels?: Record<string, string> | null } | null>;
  /** Inspects of the containers a workspace launched through its Docker proxy (D256). */
  listOwnedContainers?(id: string): Promise<OwnedContainerInfo[]>;
  servicesDebounceMs?: number;
  timers?: Timers;
  /** Prepares certs (Windows) and returns a control client. */
  makeClient(): Promise<Pick<GatekeeperClient, 'health' | 'putState' | 'decideAsk' | 'openEvents'>>;
  daemonInfo(): Promise<{ operatingSystem?: string | null }>;
  resolveHostIps(gatewayId: string): Promise<string[]>;
  mcpPort: number;
  dockerPort: number;
  /** Windows: the app's MCP TLS listener for linked workspaces (D280). */
  mcpTlsPort?: number;
  /** Writes the v2 cert files (all platforms) and, on Windows, starts the MCP TLS listener. Runs before the gateway container is created. */
  prepareLinkTls?(): Promise<void>;
  /** Reissues workspace link certs within 10 days of expiry; run at start and daily. */
  sweepLinkCerts?(): Promise<void>;
  sweepMs?: number;
  log(level: GatewayLogLevel, type: string, message: string, workspaceId?: string): void;
  /** `network-access` audit rows (Require TLS refusals and exemption use). */
  audit?(row: AccessAuditRow): void;
  onProgress?(message: string): void;
  onStatePushed?(state: GatewayState): void;
  readyAttempts?: number;
  readyDelayMs?: number;
  watchdogMs?: number;
  sleep?(ms: number): Promise<void>;
  setInterval?(fn: () => void, ms: number): unknown;
  clearInterval?(h: unknown): void;
}

interface Running {
  gatewayId: string;
  client: Pick<GatekeeperClient, 'health' | 'putState' | 'decideAsk' | 'openEvents'>;
  pusher: StatePusher;
  events: EventsSubscription;
  denyCidrs: string[];
  dockerHostIp: string | null;
  contract: number;
}

const status = (e: unknown) => (e as { statusCode?: number })?.statusCode;

export class GatewayManager {
  private running: Running | null = null;
  private starting: Promise<Running> | null = null;
  private watchdog: unknown = null;
  private sweeper: unknown = null;
  private stopped = false;
  private lastRevision = 0;
  private readonly lastDropped = new Map<string, string>();
  private readonly services: Debouncer;
  readonly asks: AskRouter;

  constructor(private readonly deps: GatewayManagerDeps) {
    this.services = new Debouncer((id) => this.reconcileServices(id), deps.servicesDebounceMs ?? 500, deps.timers);
    this.asks = new AskRouter(
      denyingAskHandler(({ ask, decision, reason }) =>
        deps.log('info', 'gateway-ask', `${decision} ${ask.subject} → ${ask.destination} (${ask.category}): ${reason}`, ask.workspaceId)
      )
    );
  }

  get image(): string {
    return this.deps.image ?? GATEWAY_IMAGE;
  }

  /** Starts (or returns) the gateway. A failed start is retried on the next call. */
  ensureRunning(): Promise<Running> {
    if (this.running) return Promise.resolve(this.running);
    this.starting ??= this.start().then(
      (r) => {
        this.running = r;
        this.starting = null;
        this.startWatchdog();
        return r;
      },
      (e) => {
        this.starting = null;
        throw e;
      }
    );
    return this.starting;
  }

  setAskHandler(h: AskHandler | null, onSettled?: AskSettledListener | null): void {
    this.asks.setHandler(h, onSettled);
  }

  /** The running gateway's contract version; null while it isn't running. */
  get contract(): number | null {
    return this.running?.contract ?? null;
  }

  /**
   * The network and env a new workspace container is created with. `link`:
   * the gateway serves CONTRACT v2, so the container gets the shim env and
   * the `claude-fleet.link` label (D287).
   */
  async prepareWorkspace(id: string, opts: { dockerEnabled?: boolean } = {}): Promise<{ network: string; env: Record<string, string>; link: boolean }> {
    const r = await this.ensureRunning();
    const { network } = await ensureWorkspaceGatewayNetwork(this.deps.docker, id, { id: r.gatewayId, name: GATEWAY_CONTAINER });
    const link = r.contract >= LINK_CONTRACT;
    const platform = this.deps.windows ? 'win32' : 'linux';
    return { network, env: link ? linkedWorkspaceEnv(platform, opts.dockerEnabled === true) : gatewayWorkspaceEnv(platform), link };
  }

  /** After a workspace container is created or started: apply direct mode, sync service aliases and push state. */
  async workspaceUp(id: string, network?: WorkspaceNetwork): Promise<void> {
    await this.applyMode(id, normalizeNetwork(network));
    if (this.running) await this.syncAliases(this.running.gatewayId, id);
    await this.push();
  }

  /** `back-<id>` with the gateway on it (D248), for a container the workspace launches. Starts the gateway if needed. */
  async backNetwork(id: string): Promise<string> {
    const r = await this.ensureRunning();
    const name = backNetworkName(id);
    const before = await this.inspectOrNull(name);
    const known = !!before && !!containerIpOn(before, r.gatewayId, GATEWAY_CONTAINER);
    const { network, gatewayIp } = await ensureBackNetwork(this.deps.docker, id, { id: r.gatewayId, name: GATEWAY_CONTAINER });
    if (!gatewayIp) throw new Error(`the gateway has no address on ${network}`);
    if (!known) await this.push();
    return network;
  }

  /** A launched container started, stopped, was removed or changed networks: re-derive services, debounced. */
  servicesChanged(id: string): void {
    if (!this.stopped) this.services.schedule(id);
  }

  /** Settles once no service reconcile is running for `id`. */
  servicesIdle(id: string): Promise<void> {
    return this.services.idle(id);
  }

  /** Recomputes the workspace's services, rejoins `ws-<id>` when the alias set changed, and pushes. */
  async reconcileServices(id: string): Promise<void> {
    const r = this.running;
    if (!r) return;
    try {
      await this.syncAliases(r.gatewayId, id);
    } catch (e) {
      this.deps.log('warn', 'gateway-services', `updating service names failed: ${String(e)}`, id);
    }
    await this.push();
  }

  /** Live policy/mode change (no restart, D250/D258). */
  async applyNetwork(id: string, network: WorkspaceNetwork): Promise<void> {
    await this.applyMode(id, network);
    await this.push();
  }

  async workspaceRemoved(id: string): Promise<void> {
    await removeWorkspaceGatewayNetworks(this.deps.docker, id, this.running?.gatewayId ?? null);
    if (this.running) await this.push();
  }

  /** Re-PUTs state when running; never starts the gateway. */
  async push(): Promise<void> {
    if (this.running) await this.running.pusher.push();
  }

  stop(): void {
    this.stopped = true;
    this.services.cancelAll();
    const clear = this.deps.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout));
    if (this.watchdog !== null) clear(this.watchdog);
    if (this.sweeper !== null) clear(this.sweeper);
    this.watchdog = null;
    this.sweeper = null;
    this.running?.events.close();
    this.running?.pusher.stop();
    if (this.running) this.lastRevision = this.running.pusher.currentRevision;
    this.running = null;
  }

  private async applyMode(id: string, network: WorkspaceNetwork): Promise<void> {
    const c = await this.deps.workspaceContainer(id);
    if (!c || !c.networks || !(wsNetworkName(id) in c.networks)) return;
    if (await setDirectEgress(this.deps.docker, c, network.mode === 'direct')) {
      this.deps.log('info', 'gateway-direct', `network mode ${network.mode}`, id);
    }
  }

  private async start(): Promise<Running> {
    const d = this.deps;
    const imageId = await ensureGatewayImage(d.docker, this.image, (m) => d.onProgress?.(m), (e, cached) =>
      d.log(cached ? 'warn' : 'error', 'gateway-image-pull', `pull ${this.image} failed: ${String(e)}${cached ? ' (using cached image)' : ''}`)
    );
    const client = await d.makeClient();
    if (d.prepareLinkTls) {
      await d.prepareLinkTls().catch((e) => d.log('warn', 'gateway-link-tls', `link certificates failed: ${String(e)}`));
    }
    const g = await ensureGatewayContainer(
      d.docker,
      { image: this.image, windows: d.windows, linux: d.linux, uid: d.uid, gid: d.gid, runDir: d.runDir, tlsDir: d.tlsDir },
      imageId
    );
    if (g.created) d.log('info', 'gateway-created', `created ${GATEWAY_CONTAINER} from ${this.image}`);
    await this.reattachAll(g.id);
    for (const w of await d.listWorkspaces()) {
      await this.syncAliases(g.id, w.id).catch((e) => d.log('warn', 'gateway-services', `updating service names failed: ${String(e)}`, w.id));
    }
    const health = await this.waitReady(client);
    const contract = typeof health.contract === 'number' ? health.contract : 1;
    const denyCidrs = await this.detectDenyCidrs(g.id);
    const dockerHostIp = denyCidrs.find((c) => c.endsWith('/32'))?.slice(0, -3) ?? (denyCidrs.length ? '192.168.65.254' : null);
    const pusher = new StatePusher({
      client,
      initialRevision: Math.max(Date.now(), this.lastRevision),
      collect: () => this.collect(g.id, denyCidrs, dockerHostIp, contract),
      onError: (e) => d.log('warn', 'gateway-state', `state push failed: ${String(e)}`),
      onPushed: (s) => d.onStatePushed?.(s)
    });
    const events = subscribeEvents(client, {
      onEvent: (e) => this.onEvent(client, e),
      onConnect: () => void pusher.push(),
      onDisconnect: (err) => d.log('warn', 'gateway-events', `events stream closed${err ? `: ${err.message}` : ''}`)
    });
    await pusher.push();
    return { gatewayId: g.id, client, pusher, events, denyCidrs, dockerHostIp, contract };
  }

  private onEvent(client: Pick<GatekeeperClient, 'decideAsk'>, e: GatekeeperEvent): void {
    if (e.type === 'ask') {
      this.asks.handle(client, e).catch((err) => this.deps.log('warn', 'gateway-ask', `deciding ${e.askId} failed: ${String(err)}`, e.workspaceId));
    } else if (e.type === 'decision') {
      if (e.askId && e.source !== 'app') this.asks.settled(e);
      if (e.reason === 'tls-exempt' || e.reason === 'require-tls') {
        this.deps.audit?.(
          tlsAuditRow({ workspaceId: e.workspaceId, subject: e.subject, destination: e.destination, outcome: e.reason === 'tls-exempt' ? 'tls-exempt-used' : 'require-tls' })
        );
        return;
      }
      if (e.decision !== 'allow') this.deps.log('info', 'gateway-decision', `${e.decision} ${e.subject} → ${e.destination} (${e.source})`, e.workspaceId);
    }
  }

  private async waitReady(client: Pick<GatekeeperClient, 'health'>): Promise<GatekeeperHealth> {
    const attempts = this.deps.readyAttempts ?? 60;
    const delay = this.deps.readyDelayMs ?? 500;
    const sleep = this.deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    let last: unknown = null;
    for (let i = 0; i < attempts; i++) {
      try {
        const h = await client.health();
        if (h.ok) return h;
      } catch (e) {
        last = e;
      }
      await sleep(delay);
    }
    throw new Error(`the network gateway didn't become ready${last ? `: ${String(last)}` : ''}`);
  }

  private async detectDenyCidrs(gatewayId: string): Promise<string[]> {
    const [info, ips] = await Promise.all([
      this.deps.daemonInfo().catch(() => ({ operatingSystem: null })),
      this.deps.resolveHostIps(gatewayId).catch(() => [] as string[])
    ]);
    return dockerHostDenyCidrs(info, ips);
  }

  private async inspectOrNull(name: string): Promise<InspectedNetwork | null> {
    try {
      return await this.deps.docker.inspectNetwork(name);
    } catch (e) {
      if (status(e) === 404) return null;
      throw e;
    }
  }

  /** A new gateway container has no workspace networks; attach every existing one. */
  private async reattachAll(gatewayId: string): Promise<void> {
    for (const w of await this.deps.listWorkspaces()) {
      for (const name of [wsNetworkName(w.id), backNetworkName(w.id)]) {
        try {
          if (await this.inspectOrNull(name)) await attachGateway(this.deps.docker, name, gatewayId, GATEWAY_CONTAINER);
        } catch (e) {
          this.deps.log('warn', 'gateway-network', `attaching ${name} failed: ${String(e)}`, w.id);
        }
      }
    }
  }

  /** Ports a service can't take: the proxy port on every listener, and on Windows the ports gatekeeper binds on all addresses. */
  private reservedPorts(): number[] {
    return [PROXY_PORT, LINK_PORT, ...(this.deps.windows ? [this.deps.mcpPort, this.deps.dockerPort, BROKER_SNI_PORT, CONTROL_CONTAINER_PORT] : [])];
  }

  private async derive(id: string) {
    const owned = this.deps.listOwnedContainers ? await this.deps.listOwnedContainers(id) : [];
    return deriveServices(owned, backNetworkName(id), this.reservedPorts());
  }

  /** Rejoins `ws-<id>` with the full alias list when it differs from the gateway's current one. */
  private async syncAliases(gatewayId: string, id: string): Promise<void> {
    const ws = wsNetworkName(id);
    const gw = await this.deps.docker.inspectContainer(gatewayId);
    const ep = gw?.NetworkSettings?.Networks?.[ws];
    if (!ep) return;
    const derived = await this.derive(id);
    const dropped = derived.dropped.join('; ');
    if (dropped !== (this.lastDropped.get(id) ?? '')) {
      if (dropped) this.deps.log('warn', 'gateway-services', `not forwarded: ${dropped}`, id);
      this.lastDropped.set(id, dropped);
    }
    const wanted = gatewayAliases(derived.aliases);
    if (!aliasesDiffer(ep.Aliases, wanted, gatewayId)) return;
    const ip = await reconnectGatewayWithAliases(this.deps.docker, ws, gatewayId, GATEWAY_CONTAINER, wanted);
    if (ip !== (ep.IPAddress || null)) this.deps.log('warn', 'gateway-services', `gateway address on ${ws} changed ${ep.IPAddress ?? '-'} → ${ip ?? '-'}`, id);
  }

  private async collect(gatewayId: string, denyCidrs: string[], dockerHostIp: string | null, contract: number): Promise<Omit<GatewayState, 'revision'>> {
    const facts: WorkspaceFacts[] = [];
    for (const w of await this.deps.listWorkspaces()) {
      const ws = await this.inspectOrNull(wsNetworkName(w.id));
      if (!ws) continue;
      const back = await this.inspectOrNull(backNetworkName(w.id));
      const container = await this.deps.workspaceContainer(w.id).catch(() => null);
      const backGatewayIp = back ? containerIpOn(back, gatewayId, GATEWAY_CONTAINER) : null;
      const services = backGatewayIp
        ? await this.derive(w.id).then(
            (x) => x.services,
            (e) => {
              this.deps.log('warn', 'gateway-services', `listing launched containers failed: ${String(e)}`, w.id);
              return [];
            }
          )
        : [];
      facts.push({
        id: w.id,
        network: normalizeNetwork(w.network),
        wsGatewayIp: containerIpOn(ws, gatewayId, GATEWAY_CONTAINER),
        backGatewayIp,
        workspaceIp: container ? containerIpOn(ws, container.id, container.name) : null,
        dockerEnabled: w.dockerEnabled,
        services,
        endpointPatterns: endpointPatterns(w.endpointBaseUrl, dockerHostIp),
        ...grantFacts(w.grants),
        linked: container?.labels?.[LINK_LABEL] === '1'
      });
    }
    const { revision: _r, ...rest } = buildGatewayState({
      revision: 0,
      windows: this.deps.windows,
      workspaces: facts,
      denyCidrs,
      mcpPort: this.deps.mcpPort,
      dockerPort: this.deps.dockerPort,
      mcpTlsPort: this.deps.mcpTlsPort,
      contract
    });
    return rest;
  }

  private startWatchdog(): void {
    if (this.stopped || this.watchdog !== null) return;
    const every = this.deps.watchdogMs ?? 30_000;
    const set = this.deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
    this.watchdog = set(() => void this.check(), every);
    if (this.deps.sweepLinkCerts && this.sweeper === null) {
      void this.sweep();
      this.sweeper = set(() => void this.sweep(), this.deps.sweepMs ?? 86_400_000);
    }
  }

  private async sweep(): Promise<void> {
    try {
      await this.deps.sweepLinkCerts?.();
    } catch (e) {
      this.deps.log('warn', 'gateway-link-tls', `link certificate sweep failed: ${String(e)}`);
    }
  }

  /** Recreates a removed or stopped gateway and replays state. */
  async check(): Promise<void> {
    const r = this.running;
    if (!r || this.stopped) return;
    try {
      const info = await this.deps.docker.inspectContainer(GATEWAY_CONTAINER);
      if (info?.Id === r.gatewayId && info.State?.Running) return;
      this.deps.log('warn', 'gateway-restart', info ? `gateway ${info.State?.Status ?? 'not running'}; restarting` : 'gateway missing; recreating');
      r.events.close();
      r.pusher.stop();
      this.lastRevision = r.pusher.currentRevision;
      this.running = null;
      await this.ensureRunning();
    } catch (e) {
      this.deps.log('warn', 'gateway-restart', `restart failed: ${String(e)}`);
    }
  }
}
