// Container env for per-operation GitHub tokens (D215/D216, D263): every
// container gets the gh shim first on PATH and git's credential helper for
// github.com via GIT_CONFIG_*; PATs are stripped once a GitHub App sign-in is set up.
// Docker's create Env replaces the image's PATH, so the base PATH comes from the
// workspace env, else the image config, else Debian's default.

import { join } from 'node:path';

export const CONTAINER_GH_CRED_HELPER = '/fleet/mcp/gh-cred.cjs';
export const CONTAINER_GH_SHIM_DIR = '/fleet/mcp/bin';

/** Host dir holding the gh shim, shared by every container. */
export function githubShimDir(userDataDir: string): string {
  return join(userDataDir, 'github-bin');
}

/** Read-only, so the container can't swap the dir for a symlink the host would write through. A Mount, not a Binds string (Windows drive letters). */
export function githubShimMount(userDataDir: string): { Type: 'bind'; Source: string; Target: string; ReadOnly: true } {
  return { Type: 'bind', Source: githubShimDir(userDataDir), Target: CONTAINER_GH_SHIM_DIR, ReadOnly: true };
}
/** Set in a container created with the wiring; workspace:list compares it with the manifest. */
export const GH_CRED_ENV_MARKER = 'CLAUDE_FLEET_GH_CRED';
export const DEFAULT_CONTAINER_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
export const STRIPPED_GITHUB_ENV = ['GITHUB_TOKEN', 'GH_TOKEN'] as const;

const HELPER_KEY = 'credential.https://github.com.helper';
export const GIT_CONFIG_ENTRIES: readonly [string, string][] = [
  // Empty resets helpers inherited from the image or ~/.gitconfig.
  [HELPER_KEY, ''],
  [HELPER_KEY, `!node ${CONTAINER_GH_CRED_HELPER} git-credential`],
  ['credential.https://github.com.useHttpPath', 'true']
];

/** The PATH value from an image's `Config.Env`, or null. */
export function pathFromImageEnv(env: readonly string[] | null | undefined): string | null {
  const e = env?.find((x) => x.startsWith('PATH='));
  return e ? e.slice('PATH='.length) : null;
}

/** `env` with the GitHub wiring applied, as a copy. `stripPat`: the desktop's client ID is a GitHub App's (D225). */
export function applyGithubEnv(env: Record<string, string>, o: { stripPat: boolean; imagePath: string | null }): Record<string, string> {
  const out = { ...env };
  if (o.stripPat) for (const k of STRIPPED_GITHUB_ENV) delete out[k];
  const base = (out.PATH ?? o.imagePath ?? DEFAULT_CONTAINER_PATH).split(':').filter((d) => d && d !== CONTAINER_GH_SHIM_DIR);
  out.PATH = [CONTAINER_GH_SHIM_DIR, ...base].join(':');
  // Appended after the workspace's own GIT_CONFIG_* entries; a malformed count would make every git command fail, so it restarts at 0.
  const raw = out.GIT_CONFIG_COUNT;
  let n = raw !== undefined && /^\d{1,3}$/.test(raw) ? Number(raw) : 0;
  for (const [k, v] of GIT_CONFIG_ENTRIES) {
    out[`GIT_CONFIG_KEY_${n}`] = k;
    out[`GIT_CONFIG_VALUE_${n}`] = v;
    n++;
  }
  out.GIT_CONFIG_COUNT = String(n);
  out[GH_CRED_ENV_MARKER] = CONTAINER_GH_CRED_HELPER;
  return out;
}
