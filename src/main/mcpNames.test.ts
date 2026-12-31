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

  it('registers one entry under both keys so both tool prefixes exist', () => {
    const entry = { type: 'stdio', command: 'node', args: ['/bridge.cjs'] };
    expect(managedMcpServers(entry)).toEqual({ 'fleet-state': entry, 'claude-fleet-state': entry });
  });

  it('allows both servers so neither prefix prompts', () => {
    expect(MCP_ALLOW_RULES).toEqual(['mcp__fleet-state', 'mcp__claude-fleet-state']);
  });
});
