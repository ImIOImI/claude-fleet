import { describe, expect, it, vi } from 'vitest';
import type { TokenUsage } from '../main/tokenMetrics.js';
import type { SessionOwner } from '../preload/sessionOwner.js';
import { createLogger } from './log.js';
import { hostTokenSpend } from './tokenSpend.js';

const U: TokenUsage = { model: 'claude-sonnet-4-6', serviceTier: null, inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
const ALICE: SessionOwner = { kind: 'user', provider: 'github', id: '42', login: 'alice', name: 'Alice A', avatarUrl: null };

function setup(lookup: (ids: readonly string[]) => Promise<Map<string, SessionOwner>>) {
  const record = vi.fn();
  const ownersOf = vi.fn(lookup);
  const lines: string[] = [];
  let name = 'Work';
  const spend = hostTokenSpend({ workspaceId: 'ws1', workspaceName: () => name, owners: { ownersOf }, log: createLogger((l) => lines.push(l)), record });
  return { spend, record, ownersOf, lines, rename: (n: string) => { name = n; } };
}

describe('hostTokenSpend', () => {
  it('tags the hosted workspace and the session owner login, never the account id or display name', async () => {
    const t = setup(async () => new Map([['s1', ALICE]]));
    await t.spend('s1', [U]);
    expect(t.ownersOf).toHaveBeenCalledWith(['s1'], ['ws1']);
    expect(t.record).toHaveBeenCalledWith('ws1', [U], { origin: 'host', workspace_name: 'Work', owner_kind: 'user', owner: 'alice' });
  });

  it('caches a found owner and re-reads the workspace name each time', async () => {
    const t = setup(async () => new Map([['s1', ALICE]]));
    await t.spend('s1', [U]);
    t.rename('Renamed');
    await t.spend('s1', [U]);
    expect(t.ownersOf).toHaveBeenCalledTimes(1);
    expect(t.record.mock.calls[1][2]).toMatchObject({ workspace_name: 'Renamed', owner: 'alice' });
  });

  it('re-queries a session with no owner yet, recording it as unknown meanwhile', async () => {
    const t = setup(async () => new Map());
    await t.spend('s1', [U]);
    await t.spend('s1', [U]);
    expect(t.ownersOf).toHaveBeenCalledTimes(2);
    expect(t.record.mock.calls[0][2]).toMatchObject({ owner_kind: 'unknown', owner: 'unknown' });
  });

  it('records without an owner when the lookup fails, and logs it', async () => {
    const t = setup(async () => { throw new Error('db down'); });
    await t.spend('s1', [U]);
    expect(t.record).toHaveBeenCalledTimes(1);
    expect(t.lines.join('\n')).toContain('token spend owner lookup failed');
  });
});
