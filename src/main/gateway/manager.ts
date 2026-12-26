// Gateway orchestration: lifecycle, network attachment, state push, events.
// Electron-free; `index.ts` supplies the real dependencies.

import { normalizeNetwork, type WorkspaceNetwork } from '../../preload/networkPolicy.js';
import { AskRouter, denyingAskHandler, type AskHandler } from './asks.js';
import { GATEWAY_CONTAINER, GATEWAY_IMAGE, backNetworkName, wsNetworkName } from './constants.js';
import { GatekeeperClient, subscribeEvents, type EventsSubscription, type GatekeeperEvent } from './control.js';
import { gatewayProxyEnv } from './containerEnv.js';
import { ensureGatewayContainer, ensureGatewayImage, type GatewayDocker } from './lifecycle.js';
import {
  attachGateway,
  containerIpOn,
  ensureWorkspaceGatewayNetwork,
  removeWorkspaceGatewayNetworks,
  setDirectEgress,
  type InspectedNetwork
} from './networks.js';
import { StatePusher } from './pusher.js';
import { buildGatewayState, dockerHostDenyCidrs, endpointPatterns, type GatewayState, type WorkspaceFacts } from './state.js';

export interface GatewayWorkspaceRef {
  id: string;
  network?: WorkspaceNetwork;
  dockerEnabled?: boolean;
  /** The model endpoint's base URL as the container sees it. */
  endpointBaseUrl?: string;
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
  workspaceContainer(id: string): Promise<{ id: string; name?: string; networks: Record<string, unknown> | null } | null>;
  /** Prepares certs (Windows) and returns a control client. */
  makeClient(): Promise<Pick<GatekeeperClient, 'health' | 'putState' | 'decideAsk' | 'openEvents'>>;
  daemonInfo(): Promise<{ operatingSystem?: string | null }>;
  resolveHostIps(gatewayId: string): Promise<string[]>;
  mcpPort: number;
  dockerPort: number;
  log(level: GatewayLogLevel, type: string, message: string, workspaceId?: string): void;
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
}

const status = (e: unknown) => (e as { statusCode?: number })?.statusCode;

export class GatewayManager {
  private running: Running | null = null;
  private starting: Promise<Running> | null = null;
  private watchdog: unknown = null;
  private stopped = false;
  private lastRevision = 0;
  readonly asks: AskRouter;

  constructor(private readonly deps: GatewayManagerDeps) {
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

  setAskHandler(h: AskHandler | null): void {
    this.asks.setHandler(h);
  }

  /** The network and env a new workspace container is created with. */
  async prepareWorkspace(id: string): Promise<{ network: string; env: Record<string, string> }> {
    const r = await this.ensureRunning();
    const { network } = await ensureWorkspaceGatewayNetwork(this.deps.docker, id, { id: r.gatewayId, name: GATEWAY_CONTAINER });
    return { network, env: gatewayProxyEnv() };
  }

  /** After a workspace container is created or started: apply direct mode and push state. */
  async workspaceUp(id: string, network?: WorkspaceNetwork): Promise<void> {
    await this.applyMode(id, normalizeNetwork(network));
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
    if (this.watchdog !== null) (this.deps.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout)))(this.watchdog);
    this.watchdog = null;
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
    const g = await ensureGatewayContainer(
      d.docker,
      { image: this.image, windows: d.windows, linux: d.linux, uid: d.uid, gid: d.gid, runDir: d.runDir, tlsDir: d.tlsDir },
      imageId
    );
    if (g.created) d.log('info', 'gateway-created', `created ${GATEWAY_CONTAINER} from ${this.image}`);
    await this.reattachAll(g.id);
    await this.waitReady(client);
    const denyCidrs = await this.detectDenyCidrs(g.id);
    const dockerHostIp = denyCidrs.find((c) => c.endsWith('/32'))?.slice(0, -3) ?? (denyCidrs.length ? '192.168.65.254' : null);
    const pusher = new StatePusher({
      client,
      initialRevision: Math.max(Date.now(), this.lastRevision),
      collect: () => this.collect(g.id, denyCidrs, dockerHostIp),
      onError: (e) => d.log('warn', 'gateway-state', `state push failed: ${String(e)}`),
      onPushed: (s) => d.onStatePushed?.(s)
    });
    const events = subscribeEvents(client, {
      onEvent: (e) => this.onEvent(client, e),
      onConnect: () => void pusher.push(),
      onDisconnect: (err) => d.log('warn', 'gateway-events', `events stream closed${err ? `: ${err.message}` : ''}`)
    });
    await pusher.push();
    return { gatewayId: g.id, client, pusher, events, denyCidrs, dockerHostIp };
  }

  private onEvent(client: Pick<GatekeeperClient, 'decideAsk'>, e: GatekeeperEvent): void {
    if (e.type === 'ask') {
      this.asks.handle(client, e).catch((err) => this.deps.log('warn', 'gateway-ask', `deciding ${e.askId} failed: ${String(err)}`, e.workspaceId));
    } else if (e.type === 'decision' && e.decision !== 'allow') {
      this.deps.log('info', 'gateway-decision', `${e.decision} ${e.subject} → ${e.destination} (${e.source})`, e.workspaceId);
    }
  }

  private async waitReady(client: Pick<GatekeeperClient, 'health'>): Promise<void> {
    const attempts = this.deps.readyAttempts ?? 60;
    const delay = this.deps.readyDelayMs ?? 500;
    const sleep = this.deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    let last: unknown = null;
    for (let i = 0; i < attempts; i++) {
      try {
        if ((await client.health()).ok) return;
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

  private async collect(gatewayId: string, denyCidrs: string[], dockerHostIp: string | null): Promise<Omit<GatewayState, 'revision'>> {
    const facts: WorkspaceFacts[] = [];
    for (const w of await this.deps.listWorkspaces()) {
      const ws = await this.inspectOrNull(wsNetworkName(w.id));
      if (!ws) continue;
      const back = await this.inspectOrNull(backNetworkName(w.id));
      const container = await this.deps.workspaceContainer(w.id).catch(() => null);
      facts.push({
        id: w.id,
        network: normalizeNetwork(w.network),
        wsGatewayIp: containerIpOn(ws, gatewayId, GATEWAY_CONTAINER),
        backGatewayIp: back ? containerIpOn(back, gatewayId, GATEWAY_CONTAINER) : null,
        workspaceIp: container ? containerIpOn(ws, container.id, container.name) : null,
        dockerEnabled: w.dockerEnabled,
        endpointPatterns: endpointPatterns(w.endpointBaseUrl, dockerHostIp)
      });
    }
    const { revision: _r, ...rest } = buildGatewayState({
      revision: 0,
      windows: this.deps.windows,
      workspaces: facts,
      denyCidrs,
      mcpPort: this.deps.mcpPort,
      dockerPort: this.deps.dockerPort
    });
    return rest;
  }

  private startWatchdog(): void {
    if (this.stopped || this.watchdog !== null) return;
    const every = this.deps.watchdogMs ?? 30_000;
    const set = this.deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
    this.watchdog = set(() => void this.check(), every);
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
