// Env for a workspace container behind the gateway (D250, D255). Set at create;
// policy changes never touch it.

import { GATEWAY_ALIAS, PROXY_PORT } from './constants.js';
import { MCP_TCP_PORT } from '../mcpSocket.js';

// No `.internal`: a model endpoint on `host.docker.internal` must go through the proxy, the only route to it.
const BASE_NO_PROXY = ['localhost', '127.0.0.1', GATEWAY_ALIAS];

export function proxyUrl(): string {
  return `http://${GATEWAY_ALIAS}:${PROXY_PORT}`;
}

/** `HTTP(S)_PROXY` both cases, and `NO_PROXY` with peer names (launched services reached by alias, D256). */
export function gatewayProxyEnv(peers: readonly string[] = []): Record<string, string> {
  const url = proxyUrl();
  const seen = new Set<string>();
  const noProxy = [...BASE_NO_PROXY, ...peers.map((p) => p.trim()).filter(Boolean)].filter((h) => {
    const k = h.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).join(',');
  return {
    HTTPS_PROXY: url,
    HTTP_PROXY: url,
    https_proxy: url,
    http_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy
  };
}

/** Proxy env plus, on Windows, the MCP address for helpers outside the MCP bridge (gh-cred, aws-cred). */
export function gatewayWorkspaceEnv(platform: NodeJS.Platform = process.platform): Record<string, string> {
  return { ...gatewayProxyEnv(), ...(platform === 'win32' ? { CLAUDE_FLEET_MCP_TCP: `${GATEWAY_ALIAS}:${MCP_TCP_PORT}` } : {}) };
}

/** Host an in-container client uses for an app endpoint on Windows (MCP 7071, Docker proxy 7072). */
export function appEndpointHost(behindGateway: boolean): string {
  return behindGateway ? GATEWAY_ALIAS : 'host.docker.internal';
}

const PROXY_VARS = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

/**
 * A launched container's `Env` with the gateway proxy added (D256). A variable
 * the create body already sets, in either case, is left alone for both cases.
 */
export function withLaunchedProxyEnv(env: readonly string[] | null | undefined, peers: readonly string[]): string[] {
  const out = [...(env ?? [])];
  const set = new Set(out.map((e) => e.split('=')[0].toUpperCase()));
  const add = gatewayProxyEnv(peers);
  for (const v of PROXY_VARS) {
    if (set.has(v)) continue;
    out.push(`${v}=${add[v]}`, `${v.toLowerCase()}=${add[v.toLowerCase()]}`);
  }
  return out;
}
