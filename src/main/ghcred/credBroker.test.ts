import { describe, expect, it } from 'vitest';
import { CredBroker, MAX_BODY, MAX_INFLIGHT, RATE_PER_MIN, type CredBrokerDeps } from './credBroker.js';
import type { WorkspaceTokenResult } from '../identity/identityService.js';

const TOKEN = 'ghu_sentinel_do_not_log';
const AT = Date.parse('2026-12-24T08:00:00.000Z');
const OK: WorkspaceTokenResult = { ok: true, token: TOKEN, expiresAt: AT };

function rig(o: { kind?: string; githubSignIn?: boolean; manifest?: null; result?: WorkspaceTokenResult; hold?: Promise<void> } = {}) {
  let t = 0;
  const logs: unknown[] = [];
  const state = { kind: o.kind ?? 'container', githubSignIn: o.githubSignIn ?? true, result: o.result ?? OK };
  const deps: CredBrokerDeps = {
    manifest: async () => (o.manifest === null ? null : { kind: state.kind, githubSignIn: state.githubSignIn }),
    workspaceToken: async () => {
      if (o.hold) await o.hold;
      return state.result;
    },
    log: (l) => void logs.push(l),
    now: () => t
  };
  return { broker: new CredBroker(deps), logs, state, advance: (ms: number) => (t += ms) };
}

const body = (b: unknown) => JSON.stringify(b);
const REPO = body({ owner: 'acme', repositories: ['a'] });

describe('CredBroker', () => {
  it('answers an opted-in container with the token and its expiry', async () => {
    const r = rig();
    expect(await r.broker.handle('W1', REPO)).toEqual({ status: 200, body: { token: TOKEN, expiresAt: '2026-12-24T08:00:00.000Z' } });
    expect(r.logs).toEqual([{ workspaceId: 'W1', repo: 'acme/a', status: 200, expiresAt: '2026-12-24T08:00:00.000Z' }]);
  });

  it('accepts an unscoped ask', async () => {
    expect((await rig().broker.handle('W1', '{}')).status).toBe(200);
  });

  it('is 204 for a workspace that has not opted in, and reads the opt-in on every request', async () => {
    const r = rig({ githubSignIn: false });
    expect(await r.broker.handle('W1', REPO)).toEqual({ status: 204 });
    r.state.githubSignIn = true;
    expect((await r.broker.handle('W1', REPO)).status).toBe(200);
    r.state.githubSignIn = false;
    expect((await r.broker.handle('W1', REPO)).status).toBe(204);
  });

  it('refuses anything but a container workspace (D213)', async () => {
    for (const o of [{ kind: 'local' }, { kind: 'remote' }, { manifest: null }] as const) {
      expect(await rig(o).broker.handle('W1', REPO)).toEqual({ status: 403, body: { error: 'not a container workspace' } });
    }
  });

  it('maps each sign-in state to a refusal naming it', async () => {
    const cases: Array<[WorkspaceTokenResult, number, string]> = [
      [{ ok: false, reason: 'signed-out' }, 403, 'GitHub sign-in: not signed in'],
      [{ ok: false, reason: 'not-github-app' }, 403, 'GitHub sign-in: not a GitHub App sign-in'],
      [{ ok: false, reason: 'unavailable' }, 503, 'GitHub sign-in: token refresh failing']
    ];
    for (const [result, status, error] of cases) expect(await rig({ result }).broker.handle('W1', REPO)).toEqual({ status, body: { error } });
  });

  it('is 400 for a malformed body', async () => {
    const r = rig();
    for (const b of ['not json', '[]', 'null', body({ owner: 1 }), body({ repositories: 'a' }), body({ repositories: [1] }), 'x'.repeat(MAX_BODY + 1)]) {
      expect((await r.broker.handle('W1', b)).status).toBe(400);
    }
  });

  it(`rate-limits a workspace to ${RATE_PER_MIN} a minute, per workspace`, async () => {
    const r = rig();
    for (let i = 0; i < RATE_PER_MIN; i++) expect((await r.broker.handle('W1', REPO)).status).toBe(200);
    expect(await r.broker.handle('W1', REPO)).toEqual({ status: 429, body: { error: 'too many requests' } });
    expect((await r.broker.handle('W2', REPO)).status).toBe(200);
    r.advance(60_001);
    expect((await r.broker.handle('W1', REPO)).status).toBe(200);
  });

  it(`allows ${MAX_INFLIGHT} requests in flight per workspace`, async () => {
    let release!: () => void;
    const r = rig({ hold: new Promise<void>((res) => (release = res)) });
    const held = Array.from({ length: MAX_INFLIGHT }, () => r.broker.handle('W1', REPO));
    expect((await r.broker.handle('W1', REPO)).status).toBe(429);
    release();
    expect((await Promise.all(held)).map((x) => x.status)).toEqual(Array(MAX_INFLIGHT).fill(200));
    expect((await r.broker.handle('W1', REPO)).status).toBe(200);
  });

  it('never puts the token anywhere but a 200 body', async () => {
    const r = rig();
    await r.broker.handle('W1', REPO);
    r.state.result = { ok: false, reason: 'signed-out' };
    const refused = await r.broker.handle('W1', REPO);
    expect(JSON.stringify(refused)).not.toContain(TOKEN);
    expect(JSON.stringify(r.logs)).not.toContain(TOKEN);
  });
});
