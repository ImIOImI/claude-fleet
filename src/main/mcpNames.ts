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

/** The `mcpServers` object for a user-facing session: one entry, both keys. */
export function managedMcpServers<T>(entry: T): Record<string, T> {
  return { [MCP_SERVER]: entry, [LEGACY_MCP_SERVER]: entry };
}

/** settings.json allow rules covering every fleet-state tool under both keys. */
export const MCP_ALLOW_RULES = [`mcp__${MCP_SERVER}`, `mcp__${LEGACY_MCP_SERVER}`];
