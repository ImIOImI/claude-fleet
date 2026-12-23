// `githubEnvMissing` on workspace:list rows: a container whose GitHub token
// wiring (set at create) doesn't match the manifest's githubAccess, so a
// recreate applies it. One inspect per container id, cached for its life.

import { GH_CRED_ENV_MARKER } from './github/containerEnv.js';

type Candidate = {
  kind?: 'container' | 'local' | 'remote';
  state: 'running' | 'paused' | 'stopped' | 'deleted' | 'unreachable';
  containerId?: string;
  githubAccess?: { repositories: string[] };
};

/** `hasEnv`: whether the container's env sets the key; null when it can't be inspected. */
export function createGithubEnvProbe(hasEnv: (containerId: string, key: string) => Promise<boolean | null>) {
  const known = new Map<string, boolean>();
  return async function withGithubEnvMissing<W extends Candidate>(list: W[]): Promise<(W & { githubEnvMissing: boolean })[]> {
    const live = new Set(list.map((w) => w.containerId).filter((c): c is string => !!c));
    for (const c of known.keys()) if (!live.has(c)) known.delete(c);
    return Promise.all(
      list.map(async (w) => {
        const eligible =
          (w.kind ?? 'container') === 'container' &&
          !!w.containerId &&
          (w.state === 'running' || w.state === 'paused' || w.state === 'stopped');
        if (!eligible) return { ...w, githubEnvMissing: false };
        const id = w.containerId as string;
        let has = known.get(id);
        if (has === undefined) {
          const r = await hasEnv(id, GH_CRED_ENV_MARKER).catch(() => null);
          if (r === null) return { ...w, githubEnvMissing: false };
          known.set(id, r);
          has = r;
        }
        return { ...w, githubEnvMissing: has !== (w.githubAccess?.repositories.length ?? 0) > 0 };
      })
    );
  };
}
