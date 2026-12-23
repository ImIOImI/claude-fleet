// gh-cred.cjs in a container workspace's MCP dir (`<userData>/mcp/<id>/`, mounted
// rw at /fleet/mcp), and the gh shim in `<userData>/github-bin/`, mounted ro at
// /fleet/mcp/bin. The container can replace anything below its MCP dir, so the
// host writes only top-level files there (a rename replaces a planted symlink).

import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { replaceFile, withKeyLock } from '../aws/configWriter.js';
import { GH_SHIM_SCRIPT, renderGhCredScript } from './credHelperScript.js';

export const GH_CRED_HELPER_FILENAME = 'gh-cred.cjs';
export const GH_SHIM_FILENAME = 'gh';

export function writeGithubFiles(mcpDir: string, opts: { tcpPort: number }): Promise<void> {
  return withKeyLock(mcpDir, async () => {
    await mkdir(mcpDir, { recursive: true });
    await replaceFile(join(mcpDir, GH_CRED_HELPER_FILENAME), renderGhCredScript(opts.tcpPort));
  });
}

/** `binDir` is host-only (githubShimDir); no container can write it. */
export function writeGithubShim(binDir: string): Promise<void> {
  return withKeyLock(binDir, async () => {
    await mkdir(binDir, { recursive: true });
    const shim = join(binDir, GH_SHIM_FILENAME);
    await replaceFile(shim, GH_SHIM_SCRIPT);
    await chmod(shim, 0o755);
  });
}
