import { describe, expect, it } from 'vitest';
import { clampToRead, GithubScopeError, revokeUserToken, scopeUserToken } from './userTokens.js';

const CREDS = { clientId: 'Iv23liTEST', clientSecret: 's3cr3t_value_0123456789' };
const BASIC = `Basic ${Buffer.from('Iv23liTEST:s3cr3t_value_0123456789').toString('base64')}`;

interface Req {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fake api.github.com for the two App user-token endpoints. */
function fakeGithub(reply: (r: Req) => { status: number; body?: unknown }) {
  const reqs: Req[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const r: Req = { method: String(init.method), url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
    reqs.push(r);
    const { status, body } = reply(r);
    return new Response(status === 204 ? null : JSON.stringify(body ?? {}), { status });
  }) as unknown as typeof fetch;
  return { reqs, fetch: f, apiBase: 'https://gh.test' };
}

describe('scopeUserToken', () => {
  it('POSTs the base token, owner target, one repository and the permissions with Basic client auth', async () => {
    const gh = fakeGithub(() => ({ status: 201, body: { token: 'ghu_scoped', expires_at: '2026-12-24T08:00:00Z' } }));
    const t = await scopeUserToken(CREDS, { baseToken: 'ghu_base', repo: 'acme/api', permissions: { contents: 'write', metadata: 'read' }, ...gh });
    expect(t).toEqual({ token: 'ghu_scoped', expiresAt: Date.parse('2026-12-24T08:00:00Z') });
    expect(gh.reqs).toHaveLength(1);
    const [r] = gh.reqs;
    expect(r.method).toBe('POST');
    expect(r.url).toBe('https://gh.test/applications/Iv23liTEST/token/scoped');
    expect(r.headers.Authorization).toBe(BASIC);
    expect(r.headers.Accept).toBe('application/vnd.github+json');
    expect(r.body).toEqual({ access_token: 'ghu_base', target: 'acme', repositories: ['api'], permissions: { contents: 'write', metadata: 'read' } });
  });

  it('clamps the loadouts repo to read (D168)', async () => {
    const gh = fakeGithub(() => ({ status: 200, body: { token: 'ghu_x', expires_at: '2026-12-24T08:00:00Z' } }));
    await scopeUserToken(CREDS, {
      baseToken: 'ghu_base',
      repo: 'sumersports/claude-fleet-loadouts',
      permissions: { contents: 'write', pull_requests: 'write', workflows: 'write' },
      ...gh
    });
    expect((gh.reqs[0].body as { permissions: unknown }).permissions).toEqual({ contents: 'read', pull_requests: 'read' });
    expect(clampToRead({ issues: 'write', workflows: 'write' })).toEqual({ issues: 'read' });
  });

  it('throws GithubScopeError with the status, never echoing the token or secret', async () => {
    for (const status of [401, 403, 404, 422, 500]) {
      const gh = fakeGithub(() => ({ status, body: { message: 'nope' } }));
      const err = await scopeUserToken(CREDS, { baseToken: 'ghu_base', repo: 'acme/api', permissions: {}, ...gh }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GithubScopeError);
      expect((err as GithubScopeError).githubStatus).toBe(status);
      expect(String((err as Error).message)).not.toMatch(/ghu_base|s3cr3t/);
    }
  });

  it("keeps GitHub's error message, bounded, with tokens and the secret masked", async () => {
    const msg = 'The permissions requested are not granted to this installation.';
    const ok = await scopeUserToken(CREDS, { baseToken: 'ghu_base', repo: 'acme/api', permissions: {}, ...fakeGithub(() => ({ status: 422, body: { message: msg } })) }).catch((e: unknown) => e);
    expect((ok as GithubScopeError).githubMessage).toBe(msg);
    const leaky = `bad ghu_base and ghs_other and ${CREDS.clientSecret}\n${'x'.repeat(400)}`;
    const err = (await scopeUserToken(CREDS, { baseToken: 'ghu_base', repo: 'acme/api', permissions: {}, ...fakeGithub(() => ({ status: 403, body: { message: leaky } })) }).catch(
      (e: unknown) => e
    )) as GithubScopeError;
    expect(err.githubMessage).toHaveLength(300);
    expect(err.githubMessage).not.toMatch(/ghu_base|ghs_other|s3cr3t|\n/);
    for (const body of [{}, { message: 7 }, 'not json']) {
      const e = (await scopeUserToken(CREDS, { baseToken: 'ghu_base', repo: 'acme/api', permissions: {}, ...fakeGithub(() => ({ status: 403, body })) }).catch((x: unknown) => x)) as GithubScopeError;
      expect(e.githubMessage).toBeUndefined();
    }
  });

  it('rejects a 200 without a token or expiry', async () => {
    const gh = fakeGithub(() => ({ status: 200, body: { token: 'ghu_x' } }));
    await expect(scopeUserToken(CREDS, { baseToken: 'b', repo: 'acme/api', permissions: {}, ...gh })).rejects.toBeInstanceOf(GithubScopeError);
  });
});

describe('revokeUserToken', () => {
  it('DELETEs exactly that token with Basic client auth', async () => {
    const gh = fakeGithub(() => ({ status: 204 }));
    await revokeUserToken(CREDS, 'ghu_scoped', gh);
    expect(gh.reqs).toEqual([
      { method: 'DELETE', url: 'https://gh.test/applications/Iv23liTEST/token', headers: expect.objectContaining({ Authorization: BASIC }), body: { access_token: 'ghu_scoped' } }
    ]);
  });

  it('throws on anything but 204', async () => {
    for (const status of [401, 404, 422]) {
      const gh = fakeGithub(() => ({ status }));
      await expect(revokeUserToken(CREDS, 'ghu_scoped', gh)).rejects.toMatchObject({ githubStatus: status });
    }
  });
});
