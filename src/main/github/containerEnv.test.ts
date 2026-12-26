import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { applyGithubEnv, DEFAULT_CONTAINER_PATH, GH_CRED_ENV_MARKER, githubShimMount, pathFromImageEnv } from './containerEnv.js';

const WIRING = {
  GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
  GIT_CONFIG_VALUE_0: '',
  GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
  GIT_CONFIG_VALUE_1: '!node /fleet/mcp/gh-cred.cjs git-credential',
  GIT_CONFIG_KEY_2: 'credential.https://github.com.useHttpPath',
  GIT_CONFIG_VALUE_2: 'true',
  GIT_CONFIG_COUNT: '3'
};

describe('applyGithubEnv', () => {
  it('wires every container and keeps PATs while no GitHub App sign-in is configured', () => {
    const env = { GITHUB_TOKEN: 'ghp_x', GH_TOKEN: 'gho_y', PATH: '/x' };
    const out = applyGithubEnv(env, { stripPat: false, imagePath: '/usr/bin' });
    expect(out).toEqual({ GITHUB_TOKEN: 'ghp_x', GH_TOKEN: 'gho_y', PATH: '/fleet/mcp/bin:/x', ...WIRING, [GH_CRED_ENV_MARKER]: '/fleet/mcp/gh-cred.cjs' });
    expect(env).toEqual({ GITHUB_TOKEN: 'ghp_x', GH_TOKEN: 'gho_y', PATH: '/x' });
  });

  it('strips PATs when the App sign-in is configured, puts the shim first on the image PATH and adds the git helper', () => {
    const out = applyGithubEnv({ GITHUB_TOKEN: 'ghp_x', GH_TOKEN: 'gho_y', FOO: '1' }, { stripPat: true, imagePath: '/usr/local/go/bin:/usr/bin' });
    expect(out).toEqual({ FOO: '1', PATH: '/fleet/mcp/bin:/usr/local/go/bin:/usr/bin', ...WIRING, [GH_CRED_ENV_MARKER]: '/fleet/mcp/gh-cred.cjs' });
  });

  it('prefers the workspace PATH, then the default, and never repeats the shim dir', () => {
    expect(applyGithubEnv({ PATH: '/fleet/mcp/bin:/opt/bin' }, { stripPat: true, imagePath: '/usr/bin' }).PATH).toBe('/fleet/mcp/bin:/opt/bin');
    expect(applyGithubEnv({}, { stripPat: true, imagePath: null }).PATH).toBe(`/fleet/mcp/bin:${DEFAULT_CONTAINER_PATH}`);
  });

  it("appends after the workspace's own GIT_CONFIG entries", () => {
    const out = applyGithubEnv({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'me' }, { stripPat: true, imagePath: null });
    expect(out.GIT_CONFIG_COUNT).toBe('4');
    expect(out.GIT_CONFIG_KEY_0).toBe('user.name');
    expect(out.GIT_CONFIG_VALUE_2).toBe('!node /fleet/mcp/gh-cred.cjs git-credential');
    expect(out.GIT_CONFIG_KEY_3).toBe('credential.https://github.com.useHttpPath');
  });

  it('restarts a malformed count at 0', () => {
    expect(applyGithubEnv({ GIT_CONFIG_COUNT: 'x' }, { stripPat: true, imagePath: null })).toMatchObject(WIRING);
  });
});

it('pathFromImageEnv', () => {
  expect(pathFromImageEnv(['A=1', 'PATH=/a:/b'])).toBe('/a:/b');
  expect(pathFromImageEnv(['A=1'])).toBeNull();
  expect(pathFromImageEnv(undefined)).toBeNull();
});

describe('githubShimMount', () => {
  it('mounts the host-only shim dir read-only over /fleet/mcp/bin', () => {
    expect(githubShimMount('/ud')).toEqual({ Type: 'bind', Source: join('/ud', 'github-bin'), Target: '/fleet/mcp/bin', ReadOnly: true });
  });
});
