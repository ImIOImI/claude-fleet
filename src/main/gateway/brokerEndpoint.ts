// Windows broker endpoint (D257): a container behind the gateway is reached at
// 127.0.0.1:7073 with TLS and SNI `<id>.broker.fleet`; an older container
// still has its own published 7070.

import type { BrokerTcpEndpoint } from '../broker.js';
import { BROKER_SNI_PORT, BROKER_TCP_PORT, brokerServerName } from './constants.js';
import { isBehindGateway } from './networks.js';

const BROKER_TCP_KEY = `${BROKER_TCP_PORT}/tcp`;

export interface BrokerInspect {
  NetworkSettings?: {
    Networks?: Record<string, unknown> | null;
    Ports?: Record<string, { HostIp?: string; HostPort?: string }[] | null> | null;
  } | null;
}

export interface GatewayClientTls {
  ca: string;
  cert: string;
  key: string;
}

export function windowsBrokerEndpoint(id: string, info: BrokerInspect, gatewayTls: () => GatewayClientTls | null): BrokerTcpEndpoint {
  if (isBehindGateway(id, info.NetworkSettings?.Networks)) {
    const t = gatewayTls();
    if (!t) throw new Error(`the network gateway's certificates aren't ready yet for workspace ${id}`);
    return { host: '127.0.0.1', port: BROKER_SNI_PORT, tls: { servername: brokerServerName(id), ...t } };
  }
  const binding = info.NetworkSettings?.Ports?.[BROKER_TCP_KEY]?.[0];
  if (!binding?.HostPort) {
    throw new Error(
      `broker TCP port ${BROKER_TCP_KEY} is not published for workspace ${id} yet ` +
        `(was the container created by a build new enough to publish it?)`
    );
  }
  return { host: '127.0.0.1', port: Number(binding.HostPort) };
}

export interface ReadyClient {
  ready(): Promise<void>;
  close(): void;
}

/**
 * A ready broker client through the gateway, retrying while the gateway
 * restarts and the workspace's shim relinks (its backoff tops out at 10 s).
 */
export async function readyThroughGateway<C extends ReadyClient>(
  make: () => C,
  opts: { budgetMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {}
): Promise<C> {
  const budget = opts.budgetMs ?? 20_000;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const until = now() + budget;
  let delay = 250;
  for (;;) {
    const client = make();
    try {
      await client.ready();
      return client;
    } catch (err) {
      client.close();
      if (now() + delay > until) throw err;
      await sleep(delay);
      delay = Math.min(delay * 2, 2_000);
    }
  }
}
