// Launching the Pi coding agent in a local workspace instead of claude-code.
// Pure apart from writing the extension file: no electron / node-pty imports.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../atomicWrite.js';
import { windowsPathToWslPath, wslInDistroPath, type WorkspaceLauncher } from '../localLauncher.js';
import type { ResolveDeps } from '../claudeResolve.js';
import extensionSource from './fleetExtension.mjs?raw';
import { PROVIDER } from './fleetExtension.mjs';

export const PI_NOT_FOUND_MESSAGE =
  'Pi was not found on this machine. Install it with `npm install -g @earendil-works/pi-coding-agent`. ' +
  'On Windows, use a WSL workspace with Pi installed in the distro.';

/** Resolve the host `pi` binary. Windows has only an npm .cmd shim, which
 *  node-pty can't spawn directly, so a native Windows launch is unsupported. */
export async function resolvePi(deps: Pick<ResolveDeps, 'env' | 'platform' | 'execFile'>): Promise<string | null> {
  const override = deps.env.CLAUDE_FLEET_LOCAL_PI_BIN?.trim();
  if (override) return override;
  if (deps.platform === 'win32') return null;
  // A GUI-launched app has a minimal PATH: fall back to the user's login shell.
  for (const [file, flag] of [['sh', '-c'], [deps.env.SHELL?.trim() || '/bin/bash', '-lic']]) {
    try {
      const { stdout } = await deps.execFile(file, [flag, 'command -v pi']);
      const hit = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('/')).pop();
      if (hit) return hit;
    } catch {
      /* not on this PATH */
    }
  }
  return null;
}

/** Write the fleet extension where Pi can load it; returns its host path. */
export async function ensurePiExtension(userData: string): Promise<string> {
  const dir = join(userData, 'pi');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'fleet-extension.mjs');
  await writeFileAtomic(path, extensionSource);
  return path;
}

/** Args for one Pi spawn. `--session-id` opens the session when it exists and
 *  creates it otherwise, so fresh and resumed tabs launch the same way. */
export function piArgs(o: { extensionPath: string; model: string; resumeOf?: string; sessionId?: string }): string[] {
  const id = o.resumeOf ?? o.sessionId;
  return [...(id ? ['--session-id', id] : []), '-e', o.extensionPath, '--provider', PROVIDER, '--model', o.model];
}

/** A host path as the agent sees it: translated into the distro for wsl. */
export function agentPath(launcher: WorkspaceLauncher, hostPath: string): string {
  if (launcher.mode !== 'wsl') return hostPath;
  const p = windowsPathToWslPath(hostPath);
  if (!p) throw new Error(`Can't translate ${hostPath} into the WSL distro, so Pi can't load fleet's extension.`);
  return p;
}

/** The transcript dir fleet's watcher reads for this workspace, as the agent sees it. */
export function piTranscriptDir(
  launcher: WorkspaceLauncher,
  workspaceRoot: string,
  deps: { hostProjectsDir: (root: string) => string; encode: (p: string) => string }
): string {
  return launcher.mode === 'wsl'
    ? `${launcher.home}/.claude/projects/${deps.encode(wslInDistroPath(workspaceRoot))}`
    : deps.hostProjectsDir(workspaceRoot);
}
