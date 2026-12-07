// Whether a workspace runs with the vault's current env resolution. A container
// records a hash of its env at create (<stateDir>/<id>/env-applied.json, no
// values); a local workspace's live sessions carry theirs (localSessions.ts).

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomicWrite.js';
import { workspaceStateDir } from './paths.js';
import { envHash } from './vaultModel.js';

function filePath(workspaceId: string): string {
  return join(workspaceStateDir(workspaceId), 'env-applied.json');
}

export async function recordEnvApplied(workspaceId: string, env: Record<string, string>): Promise<void> {
  await mkdir(workspaceStateDir(workspaceId), { recursive: true });
  await writeFileAtomic(filePath(workspaceId), JSON.stringify({ hash: envHash(env), at: Date.now() }));
}

export async function readEnvApplied(workspaceId: string): Promise<string | null> {
  try {
    const raw = await readFile(filePath(workspaceId), 'utf8');
    const parsed = JSON.parse(raw) as { hash?: unknown };
    return typeof parsed.hash === 'string' ? parsed.hash : null;
  } catch {
    return null;
  }
}

export interface EnvPendingDeps {
  kind: (ws: string) => Promise<'container' | 'local' | 'remote' | null>;
  /** Container: hash recorded at create. */
  applied: (ws: string) => Promise<string | null>;
  /** Local: hashes of the env each live session was spawned with. */
  localHashes: (ws: string) => string[];
  current: (ws: string) => Promise<Record<string, string>>;
  /** An undecryptable vault resolves to {}; nothing can be judged stale then. */
  degraded?: () => Promise<boolean>;
}

/** True when the env a workspace runs with differs from the vault's current
 *  resolution: a container until recreated, a local workspace while any live
 *  session still holds an older env. */
export async function isEnvPending(ws: string, d: EnvPendingDeps): Promise<boolean> {
  if (await d.degraded?.()) return false;
  if ((await d.kind(ws)) === 'local') {
    const live = d.localHashes(ws);
    if (live.length === 0) return false;
    const h = envHash(await d.current(ws));
    return live.some((x) => x !== h);
  }
  const h = await d.applied(ws);
  if (h === null) return false;
  return h !== envHash(await d.current(ws));
}

type StaleCandidate = {
  id: string;
  kind?: 'container' | 'local' | 'remote';
  state: 'running' | 'paused' | 'stopped' | 'deleted' | 'unreachable';
};

/** Copies of `list` with `envStale`. A deleted container is recreated on resume
 *  anyway, and an unreachable one can't be acted on, so neither is stale. */
export async function withEnvStale<W extends StaleCandidate>(
  list: W[],
  d: Omit<EnvPendingDeps, 'kind'>
): Promise<(W & { envStale: boolean })[]> {
  const degraded = (await d.degraded?.()) ?? false;
  return Promise.all(
    list.map(async (w) => {
      const kind = w.kind ?? 'container';
      const eligible = !degraded && kind !== 'remote' && (w.state === 'running' || w.state === 'paused' || (w.state === 'stopped' && kind === 'container'));
      const envStale = eligible && (await isEnvPending(w.id, { ...d, degraded: undefined, kind: async () => kind }));
      return { ...w, envStale };
    })
  );
}
