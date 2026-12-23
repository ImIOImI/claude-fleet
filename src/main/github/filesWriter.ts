// gh-cred.cjs and bin/gh in a container workspace's MCP dir (`<userData>/mcp/<id>/`,
// mounted at /fleet/mcp). Written for every container workspace; the container
// uses them only when it was created with GitHub access (containerEnv.ts).

import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { replaceFile, withKeyLock } from '../aws/configWriter.js';
import { GH_SHIM_SCRIPT, renderGhCredScript } from './credHelperScript.js';

export const GH_CRED_HELPER_FILENAME = 'gh-cred.cjs';
export const GH_SHIM_RELPATH = join('bin', 'gh');

export function writeGithubFiles(mcpDir: string, opts: { tcpPort: number }): Promise<void> {
  return withKeyLock(mcpDir, async () => {
    await mkdir(join(mcpDir, 'bin'), { recursive: true });
    await replaceFile(join(mcpDir, GH_CRED_HELPER_FILENAME), renderGhCredScript(opts.tcpPort));
    const shim = join(mcpDir, GH_SHIM_RELPATH);
    await replaceFile(shim, GH_SHIM_SCRIPT);
    await chmod(shim, 0o755);
  });
}
