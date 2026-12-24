// `aws-config` and `aws-cred.cjs` in a container workspace's MCP dir
// (`<userData>/mcp/<id>/`, mounted at /fleet/mcp). The container's
// AWS_CONFIG_FILE points at the config; each profile shells out to the helper.

import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { renderCredHelperScript } from './credHelperScript.js';
import type { AwsRoleEntry } from './types.js';

export const AWS_CONFIG_FILENAME = 'aws-config';
export const AWS_CRED_HELPER_FILENAME = 'aws-cred.cjs';
export const CONTAINER_AWS_CONFIG = '/fleet/mcp/aws-config';
export const CONTAINER_AWS_CRED_HELPER = '/fleet/mcp/aws-cred.cjs';

const HEADER = '# Written by claude-fleet. Edits are overwritten.\n';

function profileBody(role: AwsRoleEntry): string {
  return `credential_process = node ${CONTAINER_AWS_CRED_HELPER} ${role.name}\nregion = ${role.region}\n`;
}

/** The config for a workspace's assigned roles, in order; index 0 is also `[default]`. */
export function renderAwsConfig(roles: AwsRoleEntry[]): string {
  if (!roles.length) return HEADER;
  const sections = [`[default]\n${profileBody(roles[0])}`, ...roles.map((r) => `[profile ${r.name}]\n${profileBody(r)}`)];
  return HEADER + sections.join('\n');
}

/** Container env pointing the AWS CLI/SDK at the bound config; a workspace's own value wins. */
export function awsConfigEnv(resolvedEnv: Record<string, string>): string[] {
  return Object.hasOwn(resolvedEnv, 'AWS_CONFIG_FILE') ? [] : [`AWS_CONFIG_FILE=${CONTAINER_AWS_CONFIG}`];
}

const locks = new Map<string, Promise<unknown>>();

/** Serialize work per key (a workspace id); a failed task doesn't block the next. */
export function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tail = next.catch(() => undefined);
  locks.set(key, tail);
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return next;
}

/** Temp file + rename so a reader never sees a partial file; a refused rename (Windows, file open) writes in place. */
export async function replaceFile(path: string, data: string): Promise<void> {
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, data, 'utf8');
  try {
    await rename(tmp, path);
  } catch {
    await rm(tmp, { force: true });
    await writeFile(path, data, 'utf8');
  }
}

/** Write the helper and the config into `mcpDir`. */
export function writeAwsFiles(mcpDir: string, roles: AwsRoleEntry[], opts: { tcpPort: number }): Promise<void> {
  return withKeyLock(mcpDir, async () => {
    await mkdir(mcpDir, { recursive: true });
    await replaceFile(join(mcpDir, AWS_CRED_HELPER_FILENAME), renderCredHelperScript(opts.tcpPort));
    await replaceFile(join(mcpDir, AWS_CONFIG_FILENAME), renderAwsConfig(roles));
  });
}
