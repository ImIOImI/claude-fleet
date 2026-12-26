// Per-workspace secret for the broker's TCP listener (Windows). Generated at
// container create, passed as CLAUDE_FLEET_BROKER_TOKEN, and kept host-only
// in <stateDir>/<id>/broker-token so main can authenticate after a restart.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const BROKER_TOKEN_ENV = 'CLAUDE_FLEET_BROKER_TOKEN';

export function newBrokerToken(): string {
  return randomBytes(32).toString('hex');
}

export async function writeBrokerToken(path: string, token: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, token, { mode: 0o600 });
  await rename(tmp, path);
}

export async function clearBrokerToken(path: string): Promise<void> {
  await rm(path, { force: true });
}

export async function readBrokerToken(path: string): Promise<string | null> {
  try {
    const t = (await readFile(path, 'utf8')).trim();
    return t || null;
  } catch {
    return null;
  }
}

export function brokerTokenFromEnv(env: readonly string[] | undefined): string | null {
  const prefix = `${BROKER_TOKEN_ENV}=`;
  const hit = (env ?? []).find((e) => e.startsWith(prefix));
  return hit ? hit.slice(prefix.length) || null : null;
}

/** The stored copy, else the container's env (a crash between create and the write). */
export async function resolveBrokerToken(path: string, containerEnv: readonly string[] | undefined): Promise<string | null> {
  return (await readBrokerToken(path)) ?? brokerTokenFromEnv(containerEnv);
}

type Candidate = {
  kind?: 'container' | 'local' | 'remote';
  state: 'running' | 'paused' | 'stopped' | 'deleted' | 'unreachable';
  containerId?: string;
};

/**
 * `brokerTokenMissing` on workspace:list rows: a container whose TCP broker
 * was created without a token. Only TCP brokers (`tcp`, i.e. Windows) need
 * one. One inspect per container id, cached for its life.
 */
export function createBrokerTokenProbe(tcp: boolean, hasEnv: (containerId: string, key: string) => Promise<boolean | null>) {
  const known = new Map<string, boolean>();
  return async function withBrokerTokenMissing<W extends Candidate>(list: W[]): Promise<(W & { brokerTokenMissing: boolean })[]> {
    const live = new Set(list.map((w) => w.containerId).filter((c): c is string => !!c));
    for (const c of known.keys()) if (!live.has(c)) known.delete(c);
    return Promise.all(
      list.map(async (w) => {
        const eligible =
          tcp &&
          (w.kind ?? 'container') === 'container' &&
          !!w.containerId &&
          (w.state === 'running' || w.state === 'paused' || w.state === 'stopped');
        if (!eligible) return { ...w, brokerTokenMissing: false };
        const id = w.containerId as string;
        let has = known.get(id);
        if (has === undefined) {
          const r = await hasEnv(id, BROKER_TOKEN_ENV).catch(() => null);
          if (r === null) return { ...w, brokerTokenMissing: false };
          known.set(id, r);
          has = r;
        }
        return { ...w, brokerTokenMissing: !has };
      })
    );
  };
}
