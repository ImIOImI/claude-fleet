// The fleet-state MCP server's names (#368). Claude derives the tool prefix
// (`mcp__<key>__tool`) from the key under `mcpServers`, not from serverInfo, so
// during the alias release every user-facing session registers the server
// under both keys and skills typing either prefix keep working. The follow-up
// release drops LEGACY_MCP_SERVER from managedMcpServers and MCP_ALLOW_RULES.
// Pure (no Electron): fleet-host imports it.

export const MCP_SERVER = 'fleet-state';
export const LEGACY_MCP_SERVER = 'claude-fleet-state';

/** App-owned tool names (allowlists, capture) use the new prefix only. */
export const fleetTool = (tool: string): string => `mcp__${MCP_SERVER}__${tool}`;

/** Set (to MCP_SERVER) only on the legacy entry's env: its bridge then adds a
 *  deprecation notice naming the new tool (mcpAlias.ts). */
export const ALIAS_ENV = 'CLAUDE_FLEET_MCP_ALIAS_OF';

/** The `mcpServers` object for a user-facing session: one entry under both
 *  keys, the legacy copy marked as the alias. A WSL entry only forwards the
 *  vars named in its WSLENV, so the alias var is added there too. */
export function managedMcpServers<T extends { env?: Record<string, string> }>(entry: T): Record<string, T> {
  const env: Record<string, string> = { ...entry.env, [ALIAS_ENV]: MCP_SERVER };
  if (entry.env?.WSLENV !== undefined) env.WSLENV = entry.env.WSLENV ? `${entry.env.WSLENV}:${ALIAS_ENV}` : ALIAS_ENV;
  return { [MCP_SERVER]: entry, [LEGACY_MCP_SERVER]: { ...entry, env } };
}

/** settings.json allow rules covering every fleet-state tool under both keys. */
export const MCP_ALLOW_RULES = [`mcp__${MCP_SERVER}`, `mcp__${LEGACY_MCP_SERVER}`];
