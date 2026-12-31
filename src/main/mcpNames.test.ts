import { describe, expect, it } from 'vitest';
import { LEGACY_MCP_SERVER, MCP_ALLOW_RULES, MCP_SERVER, fleetTool, managedMcpServers } from './mcpNames';

describe('mcpNames (#368 alias release)', () => {
  it('names the server fleet-state, with claude-fleet-state as the legacy alias', () => {
    expect(MCP_SERVER).toBe('fleet-state');
    expect(LEGACY_MCP_SERVER).toBe('claude-fleet-state');
  });

  it('builds tool names under the new prefix', () => {
    expect(fleetTool('post_todo')).toBe('mcp__fleet-state__post_todo');
  });

  it('registers the entry under both keys; the legacy one tells its bridge it is the alias', () => {
    const entry = { type: 'stdio', command: 'node', args: ['/bridge.cjs'], env: { CLAUDE_FLEET_MCP_UNIX: '/s' } };
    expect(managedMcpServers(entry)).toEqual({
      'fleet-state': entry,
      'claude-fleet-state': { ...entry, env: { CLAUDE_FLEET_MCP_UNIX: '/s', CLAUDE_FLEET_MCP_ALIAS_OF: 'fleet-state' } }
    });
  });

  it('forwards the alias var across WSL interop when the entry names its vars in WSLENV', () => {
    const entry = { type: 'stdio', command: '/mnt/c/Fleet.exe', args: ['C:\\b.cjs'], env: { ELECTRON_RUN_AS_NODE: '1', WSLENV: 'ELECTRON_RUN_AS_NODE' } };
    expect(managedMcpServers(entry)['claude-fleet-state'].env).toEqual({
      ELECTRON_RUN_AS_NODE: '1',
      CLAUDE_FLEET_MCP_ALIAS_OF: 'fleet-state',
      WSLENV: 'ELECTRON_RUN_AS_NODE:CLAUDE_FLEET_MCP_ALIAS_OF'
    });
  });

  it('allows both servers so neither prefix prompts', () => {
    expect(MCP_ALLOW_RULES).toEqual(['mcp__fleet-state', 'mcp__claude-fleet-state']);
  });
});
