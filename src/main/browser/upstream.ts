// Which upstream a browser request takes (D259): a workspace behind the
// network gateway sends everything but its own loopback to the gateway's
// workspace-subject proxy listener; any other workspace dials directly.

import net from 'node:net';
import { PROXY_PORT } from '../gateway/constants.js';

/** Null: the workspace isn't behind the gateway. `address` null: it is, but the gateway has no address on `ws-<id>`. `link`: the container's shim is the proxy. */
export type GatewayRoute = { address: string | null; link?: boolean } | null;

/** `link`: a broker DIAL without `host` to the shim on the container's loopback, judged as the workspace subject. */
export type Upstream = { kind: 'direct' } | { kind: 'gateway'; address: string; port: number } | { kind: 'link'; port: number };

export const GATEWAY_DOWN = "the network gateway isn't running; it restarts within 30 s, or restart the app";

/** The container's own loopback, which the gateway can never reach (NO_PROXY lists it too). */
export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (h === 'localhost') return true;
  if (net.isIPv4(h)) return h.startsWith('127.');
  if (net.isIPv6(h)) return h === '::1' || /^::ffff:127\./.test(h);
  return false;
}

/** Throws rather than falling back to a direct dial when the gateway is expected but absent. */
export function selectUpstream(host: string, gateway: GatewayRoute): Upstream {
  if (!gateway || isLoopbackHost(host)) return { kind: 'direct' };
  if (gateway.link) return { kind: 'link', port: PROXY_PORT };
  if (!gateway.address) throw new Error(GATEWAY_DOWN);
  return { kind: 'gateway', address: gateway.address, port: PROXY_PORT };
}

/** The broker's allow list for a DIAL to exactly `address`. */
export function hostCidr(address: string): string {
  return `${address}/${net.isIPv6(address) ? 128 : 32}`;
}

/** `host:port` as the proxy saw it, from a page URL; null for non-web URLs. */
export function destinationOf(url: string): string | null {
  try {
    const u = new URL(url);
    const port = u.port || ({ 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443' } as Record<string, string>)[u.protocol];
    if (!port) return null;
    return `${u.hostname.replace(/^\[|\]$/g, '').toLowerCase()}:${port}`;
  } catch {
    return null;
  }
}
