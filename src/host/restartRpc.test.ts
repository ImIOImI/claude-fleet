import { describe, expect, it, vi } from 'vitest';
import type { Tier } from '../main/identity/grants.js';
import { RestartError, type Principal, type RestartRefusal, type RestartResult } from './attachHub.js';
import { restartRpcChannels } from './restartRpc.js';
import { dispatchRpc } from './rpc.js';
import { person } from './testFakes.js';

const caller = (tier: Tier): Principal => ({ identity: person('alice', 1), tier });
const OK: RestartResult = { ok: true, replayed: false, fresh: false };
const hubOf = () => ({ restart: vi.fn(async (_id: string, _p: Principal, _o?: { fresh?: boolean }) => OK) });

describe('sessions:restart', () => {
  it('is session tier; read and steer get 403 without reaching the hub', async () => {
    const hub = hubOf();
    const reg = restartRpcChannels(hub);
    expect(reg.get('sessions:restart')!.tier).toBe('session');
    for (const t of ['read', 'steer'] as const) {
      expect((await dispatchRpc(reg, 'sessions:restart', { args: ['tab'] }, caller(t))).status).toBe(403);
    }
    expect(hub.restart).not.toHaveBeenCalled();
  });

  it('passes the id, the verified caller and fresh to the hub', async () => {
    const hub = hubOf();
    const reg = restartRpcChannels(hub);
    expect(await dispatchRpc(reg, 'sessions:restart', { args: ['tab'] }, caller('session'))).toEqual({ status: 200, body: { ok: true, result: OK } });
    await dispatchRpc(reg, 'sessions:restart', { args: ['tab', { fresh: true }] }, caller('session'));
    await dispatchRpc(reg, 'sessions:restart', { args: ['tab', {}] }, caller('session'));
    expect(hub.restart.mock.calls).toEqual([
      ['tab', caller('session'), { fresh: false }],
      ['tab', caller('session'), { fresh: true }],
      ['tab', caller('session'), { fresh: false }]
    ]);
  });

  it.each([[[]], [['bad id']], [[7]], [['tab', { fresh: 'yes' }]], [['tab', { fresh: true, owner: 'x' }]], [['tab', null]], [['tab', []]], [['tab', {}, 1]]])(
    '400s %j',
    async (args) => {
      const hub = hubOf();
      expect((await dispatchRpc(restartRpcChannels(hub), 'sessions:restart', { args }, caller('session'))).status).toBe(400);
      expect(hub.restart).not.toHaveBeenCalled();
    }
  );

  it.each<[RestartRefusal, number]>([
    ['draining', 503], ['gone', 400], ['headless', 403], ['no-conversation', 409], ['published', 403], ['unavailable', 503], ['failed', 500]
  ])('maps %s to %d with its message', async (code, status) => {
    const reg = restartRpcChannels({ restart: async () => { throw new RestartError(code, `${code} text`); } });
    expect(await dispatchRpc(reg, 'sessions:restart', { args: ['tab'] }, caller('session'))).toEqual({ status, body: { ok: false, error: `${code} text` } });
  });
});
