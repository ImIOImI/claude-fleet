// Services the workspace reaches through the gateway (D256): each running
// launched container's exposed TCP ports, under its names, forwarded to its
// `back-<id>` address. Pure apart from the injected timers in `Debouncer`.

import { GATEWAY_ALIAS } from './constants.js';

export interface OwnedContainerInfo {
  Id: string;
  Name?: string;
  State?: { Running?: boolean } | null;
  Config?: { ExposedPorts?: Record<string, unknown> | null; Hostname?: string } | null;
  NetworkSettings?: {
    Networks?: Record<string, { IPAddress?: string; Aliases?: string[] | null; DNSNames?: string[] | null }> | null;
  } | null;
}

export interface GatewayService {
  port: number;
  target: string;
  /** Names the workspace uses for this service (CONTRACT.md `services[].names`). */
  names: string[];
}

export interface DerivedServices {
  services: GatewayService[];
  /** Every name a service is reachable by: the gateway's aliases on `ws-<id>` besides `cf-gateway`. */
  aliases: string[];
  /** One line per port that couldn't be forwarded. */
  dropped: string[];
}

// Single labels only: a dotted alias like `pypi.org` would let a launched container answer for a real host on `ws-<id>`.
const SERVICE_NAME = /^[a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?$/;

/** Names on `ws-<id>` a launched container may never take: the gateway's and the workspace container's. */
export function isReservedAlias(name: string): boolean {
  const n = name.trim().toLowerCase();
  return n === GATEWAY_ALIAS || n.startsWith('cf-') || n === 'localhost';
}

/** A container's single-label DNS names on every network: its name, aliases and `DNSNames`, minus short ids and reserved names. */
export function containerNames(c: OwnedContainerInfo): string[] {
  const out = new Set<string>();
  const add = (raw: string | undefined | null) => {
    const n = raw?.replace(/^\//, '').trim().toLowerCase();
    if (!n || !SERVICE_NAME.test(n) || isReservedAlias(n)) return;
    if (/^[0-9a-f]{12,64}$/.test(n) && c.Id.toLowerCase().startsWith(n)) return;
    out.add(n);
  };
  add(c.Name);
  for (const ep of Object.values(c.NetworkSettings?.Networks ?? {})) {
    for (const a of ep.Aliases ?? []) add(a);
    for (const a of ep.DNSNames ?? []) add(a);
  }
  return [...out].sort();
}

/** TCP ports from `Config.ExposedPorts` (the image's merged with the create body's). */
export function exposedTcpPorts(c: OwnedContainerInfo): number[] {
  const out = new Set<number>();
  for (const k of Object.keys(c.Config?.ExposedPorts ?? {})) {
    const [p, proto = 'tcp'] = k.split('/');
    const n = Number(p);
    if (proto === 'tcp' && Number.isInteger(n) && n > 0 && n < 65536) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * One forward per port: the gateway has one address on `ws-<id>`, so two
 * services can't share a port. Containers are taken in name order, the first
 * wins; `reservedPorts` (proxy, app endpoints) are never forwarded.
 */
export function deriveServices(
  containers: readonly OwnedContainerInfo[],
  backNetwork: string,
  reservedPorts: readonly number[]
): DerivedServices {
  const byPort = new Map<number, GatewayService>();
  const owner = new Map<number, string>();
  const aliases = new Set<string>();
  const dropped: string[] = [];
  const reserved = new Set(reservedPorts);
  const running = containers
    .filter((c) => c.State?.Running)
    .map((c) => ({ c, names: containerNames(c), ip: c.NetworkSettings?.Networks?.[backNetwork]?.IPAddress }))
    .filter((x) => x.names.length > 0 && x.ip)
    .sort((a, b) => a.names[0].localeCompare(b.names[0]));
  for (const { c, names, ip } of running) {
    const label = names[0];
    let any = false;
    for (const port of exposedTcpPorts(c)) {
      if (reserved.has(port)) {
        dropped.push(`${label}:${port} uses a port the gateway reserves`);
        continue;
      }
      const prev = owner.get(port);
      if (prev) {
        dropped.push(`${label}:${port} conflicts with ${prev}:${port}; one service per port`);
        continue;
      }
      owner.set(port, label);
      byPort.set(port, { port, target: `${ip}:${port}`, names });
      any = true;
    }
    if (any) for (const n of names) aliases.add(n);
  }
  return {
    services: [...byPort.values()].sort((a, b) => a.port - b.port),
    aliases: [...aliases].sort(),
    dropped
  };
}

/** The full alias list the gateway joins `ws-<id>` with. */
export function gatewayAliases(serviceAliases: readonly string[]): string[] {
  return [GATEWAY_ALIAS, ...[...new Set(serviceAliases.map((a) => a.toLowerCase()))].filter((a) => a !== GATEWAY_ALIAS).sort()];
}

/** Whether the gateway's current aliases differ from the wanted list (order, case and Docker's own short-id alias ignored). */
export function aliasesDiffer(current: readonly string[] | null | undefined, wanted: readonly string[], gatewayId: string): boolean {
  const norm = (xs: readonly string[]) =>
    [...new Set(xs.map((x) => x.toLowerCase()).filter((x) => !(x.length >= 12 && gatewayId.toLowerCase().startsWith(x))))].sort();
  const a = norm(current ?? []);
  const b = norm(wanted);
  return a.length !== b.length || a.some((x, i) => x !== b[i]);
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}

const realTimers: Timers = {
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout)
};

/** Per-key trailing debounce; a run in flight is followed by one more if scheduled meanwhile. */
export class Debouncer {
  private readonly timers = new Map<string, unknown>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();

  constructor(
    private readonly run: (key: string) => Promise<void>,
    private readonly ms: number,
    private readonly t: Timers = realTimers
  ) {}

  schedule(key: string): void {
    const prev = this.timers.get(key);
    if (prev !== undefined) this.t.clearTimeout(prev);
    this.timers.set(key, this.t.setTimeout(() => this.fire(key), this.ms));
  }

  private fire(key: string): void {
    this.timers.delete(key);
    if (this.running.has(key)) {
      this.again.add(key);
      return;
    }
    const p = this.run(key)
      .catch(() => undefined)
      .finally(() => {
        this.running.delete(key);
        if (this.again.delete(key)) this.fire(key);
      });
    this.running.set(key, p);
  }

  /** Settles when nothing is scheduled or running for `key`. */
  async idle(key: string): Promise<void> {
    while (this.running.has(key)) await this.running.get(key);
  }

  cancelAll(): void {
    for (const h of this.timers.values()) this.t.clearTimeout(h);
    this.timers.clear();
  }
}
