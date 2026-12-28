import { describe, expect, it, vi } from 'vitest';
import { auditRow } from './audit.js';
import { GithubTokenBroker, type TokenBrokerLogEntry } from './tokenBroker.js';

describe('auditRow', () => {
  it('records workspace, repo, level, login and issue/revoke times', () => {
    expect(
      auditRow({ workspaceId: 'W', repo: 'acme/api', outcome: 'revoked', login: 'octocat', level: 'write', issuedAt: 0, revokedAt: 60_000, expiresAt: 3_600_000, cause: 'op-end' })
    ).toEqual({
      source: 'main',
      type: 'github-token',
      level: 'info',
      message: 'github token for acme/api as octocat: revoked [op-end]',
      workspaceId: 'W',
      extra: {
        repo: 'acme/api',
        outcome: 'revoked',
        login: 'octocat',
        level: 'write',
        issuedAt: '1970-01-01T00:00:00.000Z',
        revokedAt: '1970-01-01T00:01:00.000Z',
        expiresAt: '1970-01-01T01:00:00.000Z',
        cause: 'op-end'
      }
    });
    expect(auditRow({ workspaceId: 'W', repo: 'acme/api', outcome: 'refused', code: 'signed-out' }).level).toBe('warn');
  });

  it('a full issue → revoke cycle through the broker never puts the token in a row', async () => {
    const rows: ReturnType<typeof auditRow>[] = [];
    const broker = new GithubTokenBroker({
      readWorkspace: async (id) => ({ id, kind: 'container', githubAccess: { rules: [{ pattern: 'acme/api', public: true, private: true, level: 'write-prs', expiresAt: null }] } }),
      source: async () => ({
        ok: true,
        minter: { login: 'octocat', mint: async () => ({ token: 'ghu_SECRETTOKEN', clientId: 'Iv1', expiresAt: Date.now() + 60_000, revoke: vi.fn(async () => undefined) }) }
      }),
      journal: { available: async () => true, add: async () => undefined, remove: async () => undefined, list: async () => [] },
      log: (e: TokenBrokerLogEntry) => rows.push(auditRow(e))
    });
    const { token } = await broker.token('W', { repo: 'acme/api' });
    await broker.revokeToken('W', { token });
    await broker.token('W', { repo: 'acme/other' }).catch(() => undefined);
    expect(rows.map((r) => r.extra.outcome)).toEqual(['issued', 'revoked', 'refused']);
    expect(rows[1].extra).toMatchObject({ login: 'octocat', level: 'write-prs', cause: 'op-end' });
    expect(rows[1].extra.issuedAt).toBeDefined();
    expect(rows[1].extra.revokedAt).toBeDefined();
    expect(JSON.stringify(rows)).not.toContain('SECRETTOKEN');
  });
});
