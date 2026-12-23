// `awsEnvMissing` on workspace:list rows: a container workspace with AWS roles
// whose container was created without AWS_CONFIG_FILE, so its roles only reach
// it after a recreate. A container's env is fixed at create, so one inspect per
// container id is cached for its life.

type Candidate = {
  kind?: 'container' | 'local' | 'remote';
  state: 'running' | 'paused' | 'stopped' | 'deleted' | 'unreachable';
  containerId?: string;
  awsRoles?: string[];
};

/** `hasEnv`: whether the container's env sets the key; null when it can't be inspected. */
export function createAwsEnvProbe(hasEnv: (containerId: string) => Promise<boolean | null>) {
  const known = new Map<string, boolean>();
  return async function withAwsEnvMissing<W extends Candidate>(list: W[]): Promise<(W & { awsEnvMissing: boolean })[]> {
    const live = new Set(list.map((w) => w.containerId).filter((c): c is string => !!c));
    for (const c of known.keys()) if (!live.has(c)) known.delete(c);
    return Promise.all(
      list.map(async (w) => {
        const eligible =
          (w.kind ?? 'container') === 'container' &&
          !!w.containerId &&
          (w.awsRoles?.length ?? 0) > 0 &&
          (w.state === 'running' || w.state === 'paused' || w.state === 'stopped');
        if (!eligible) return { ...w, awsEnvMissing: false };
        const id = w.containerId as string;
        let has = known.get(id);
        if (has === undefined) {
          const r = await hasEnv(id).catch(() => null);
          if (r !== null) known.set(id, r);
          has = r ?? true;
        }
        return { ...w, awsEnvMissing: !has };
      })
    );
  };
}
