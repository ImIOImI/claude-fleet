// Names, ports and the image pin shared by the gateway modules (D246, CONTRACT.md).

export const GATEWAY_IMAGE_REPO = 'ghcr.io/imioimi/claude-fleet/gateway';
/** Bump deliberately; a change recreates `cf-gateway` on the next app start. */
export const GATEWAY_IMAGE_TAG = '0.1.0';
export const GATEWAY_IMAGE = `${GATEWAY_IMAGE_REPO}:${GATEWAY_IMAGE_TAG}`;

export const GATEWAY_CONTAINER = 'cf-gateway';
/** The gateway's network alias on every `ws-<id>`; container env points here. */
export const GATEWAY_ALIAS = 'cf-gateway';
export const EGRESS_NETWORK = 'fleet-egress';

export const ROLE_LABEL = 'claude-fleet.role';
/** Not `claude-fleet.owner`: the Docker proxy treats owner-labelled networks as attachable by the workspace (D256). */
export const NETWORK_OF_LABEL = 'claude-fleet.network-of';
export const MANAGED_LABEL = 'com.claude-fleet.managed';
export const GATEWAY_IMAGE_LABEL = 'com.claude-fleet.gateway-image';

export const PROXY_PORT = 3128;
/** Windows: shared TLS SNI listener for brokers, container port and host loopback port (D257). */
export const BROKER_SNI_PORT = 7073;
/** Windows: gatekeeper control, host loopback port → container 9443. */
export const CONTROL_HOST_PORT = 7074;
export const CONTROL_CONTAINER_PORT = 9443;
export const CONTAINER_CONTROL_DIR = '/run/gatekeeper';
export const CONTAINER_CONTROL_SOCKET = `${CONTAINER_CONTROL_DIR}/control.sock`;
export const CONTAINER_TLS_DIR = '/etc/gatekeeper/tls';
/** The in-container broker's TCP port on Windows; the gateway forwards SNI traffic to it. */
export const BROKER_TCP_PORT = 7070;
export const BROKER_SNI_SUFFIX = '.broker.fleet';

export function wsNetworkName(id: string): string {
  return `ws-${id}`;
}

export function backNetworkName(id: string): string {
  return `back-${id}`;
}

export function brokerServerName(id: string): string {
  return `${id.toLowerCase()}${BROKER_SNI_SUFFIX}`;
}
