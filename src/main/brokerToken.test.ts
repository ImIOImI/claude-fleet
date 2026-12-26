import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BROKER_TOKEN_ENV,
  brokerTokenFromEnv,
  clearBrokerToken,
  createBrokerTokenProbe,
  newBrokerToken,
  readBrokerToken,
  resolveBrokerToken,
  writeBrokerToken
} from './brokerToken.js';

describe('broker token storage', () => {
  it('generates 32 random bytes as hex', () => {
    const a = newBrokerToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(newBrokerToken()).not.toBe(a);
  });

  it('round-trips through a host-only file and clears', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'broker-token-')), 'ws', 'broker-token');
    expect(await readBrokerToken(path)).toBeNull();
    await writeBrokerToken(path, 'abc');
    expect(await readBrokerToken(path)).toBe('abc');
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    await clearBrokerToken(path);
    expect(await readBrokerToken(path)).toBeNull();
  });

  it('prefers the stored copy and falls back to the container env', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'broker-token-')), 'broker-token');
    const env = ['HOME=/home/fleet', `${BROKER_TOKEN_ENV}=fromenv`];
    expect(brokerTokenFromEnv(env)).toBe('fromenv');
    expect(brokerTokenFromEnv([`${BROKER_TOKEN_ENV}=`])).toBeNull();
    expect(await resolveBrokerToken(path, env)).toBe('fromenv');
    expect(await resolveBrokerToken(path, undefined)).toBeNull();
    await writeBrokerToken(path, 'stored');
    expect(await resolveBrokerToken(path, env)).toBe('stored');
  });
});

describe('createBrokerTokenProbe', () => {
  const row = (over: Record<string, unknown> = {}) => ({ id: 'w1', kind: 'container' as const, state: 'running' as const, containerId: 'c1', ...over });

  it('flags TCP containers without the token env', async () => {
    const hasEnv = vi.fn(async (c: string, key: string) => key === BROKER_TOKEN_ENV && c === 'c2');
    const probe = createBrokerTokenProbe(true, hasEnv);
    const out = await probe([row(), row({ id: 'w2', containerId: 'c2' }), row({ id: 'w3', kind: 'local' }), row({ id: 'w4', containerId: undefined, state: 'deleted' })]);
    expect(out.map((w) => w.brokerTokenMissing)).toEqual([true, false, false, false]);
    expect(hasEnv).toHaveBeenCalledTimes(2);
  });

  it('never flags unix-socket hosts and caches per container', async () => {
    const hasEnv = vi.fn(async () => false);
    expect((await createBrokerTokenProbe(false, hasEnv)([row()]))[0].brokerTokenMissing).toBe(false);
    expect(hasEnv).not.toHaveBeenCalled();
    const probe = createBrokerTokenProbe(true, hasEnv);
    await probe([row()]);
    await probe([row()]);
    expect(hasEnv).toHaveBeenCalledTimes(1);
    expect((await createBrokerTokenProbe(true, async () => null)([row()]))[0].brokerTokenMissing).toBe(false);
  });
});
