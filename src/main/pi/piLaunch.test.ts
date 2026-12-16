import { describe, expect, it, vi } from 'vitest';
import { agentPath, containerRunsPi, piArgs, piContainerArgs, piContainerEnv, piTranscriptDir, resolvePi } from './piLaunch.js';
import { wrapSpawnForLauncher, type WorkspaceLauncher } from '../localLauncher.js';

const wsl: WorkspaceLauncher = {
  mode: 'wsl', distro: 'Ubuntu', shell: '/usr/bin/zsh', home: '/home/t', claudePath: '/home/t/.local/bin/claude'
};

describe('piArgs', () => {
  const base = { extensionPath: '/x.mjs', model: 'qwen4-35b' };
  it('uses --session-id for fresh and resumed tabs; resume wins', () => {
    expect(piArgs({ ...base, sessionId: 'new' }).slice(0, 2)).toEqual(['--session-id', 'new']);
    expect(piArgs({ ...base, sessionId: 'new', resumeOf: 'old' }).slice(0, 2)).toEqual(['--session-id', 'old']);
  });
  it('selects the fleet provider and model', () => {
    expect(piArgs(base)).toEqual(['-e', '/x.mjs', '--provider', 'claude-fleet', '--model', 'qwen4-35b']);
  });
});

describe('resolvePi', () => {
  it('falls back to the login shell when the inherited PATH lacks pi', async () => {
    const execFile = vi.fn(async (file: string) => {
      if (file === 'sh') throw new Error('not found');
      return { stdout: 'motd banner\n/opt/brew/bin/pi\n' };
    });
    expect(await resolvePi({ env: { SHELL: '/bin/zsh' }, platform: 'linux', execFile })).toBe('/opt/brew/bin/pi');
    expect(execFile).toHaveBeenLastCalledWith('/bin/zsh', ['-lic', 'command -v pi']);
  });
  it('is unsupported natively on Windows', async () => {
    expect(await resolvePi({ env: {}, platform: 'win32', execFile: vi.fn() })).toBeNull();
  });
});

describe('wsl', () => {
  it('translates host paths, and refuses one the distro cannot open', () => {
    expect(agentPath(wsl, 'C:\\Users\\t\\AppData\\x.mjs')).toBe('/mnt/c/Users/t/AppData/x.mjs');
    expect(() => agentPath(wsl, '\\\\share\\x.mjs')).toThrow(/WSL distro/);
  });
  it('writes transcripts where the watcher polls, for the in-distro cwd', () => {
    const deps = { hostProjectsDir: () => 'unused', encode: (p: string) => p.replace(/\//g, '-') };
    expect(piTranscriptDir(wsl, '/home/t/repo', deps)).toBe('/home/t/.claude/projects/-home-t-repo');
    expect(piTranscriptDir(wsl, 'C:\\repo', deps)).toBe('/home/t/.claude/projects/-mnt-c-repo');
  });
  it('execs pi, not the pinned claude, and forwards what the extension reads', () => {
    const inner = vi.fn();
    wrapSpawnForLauncher(wsl, inner, { workspaceId: 'w', platform: 'win32', windowsCwd: 'C:\\', wslBinary: 'pi' })({
      file: 'pi', args: ['--session-id', 's'], cwd: '/repo', cols: 1, rows: 1,
      env: { CLAUDE_FLEET_BROKER_SESSION_ID: 't', CLAUDE_FLEET_TRANSCRIPT_DIR: '/d', CLAUDE_FLEET_MCP_CONFIG: '/m', ANTHROPIC_MODEL: 'q' }
    });
    const call = inner.mock.calls[0][0];
    expect(call.args.at(-1)).toContain("exec 'pi' '--session-id' 's'");
    for (const k of ['CLAUDE_FLEET_TRANSCRIPT_DIR', 'CLAUDE_FLEET_MCP_CONFIG', 'ANTHROPIC_MODEL']) {
      expect(call.env.WSLENV).toContain(`${k}/u`);
    }
  });
});

describe('containers', () => {
  const env = piContainerEnv({ workingDir: '/workspace/app', contextLength: 65536, encode: (p) => p.replace(/\//g, '-') });
  it('keeps transcripts and Pi state under the mounted ~/.claude', () => {
    expect(env).toContain('CLAUDE_FLEET_TRANSCRIPT_DIR=/home/fleet/.claude/projects/-workspace-app');
    expect(env).toContain('PI_CODING_AGENT_DIR=/home/fleet/.claude/pi');
    expect(env).toContain('CLAUDE_FLEET_CONTEXT_LENGTH=65536');
  });
  it("reads the agent and model from the container's own env", () => {
    expect(containerRunsPi(env)).toBe(true);
    expect(containerRunsPi(['ANTHROPIC_MODEL=m'])).toBe(false);
    expect(containerRunsPi(undefined)).toBe(false);
    expect(piContainerArgs([...env, 'ANTHROPIC_MODEL=qwen'], 's1')).toEqual([
      '--session-id', 's1', '-e', '/usr/local/lib/claude-fleet-pi/fleet-extension.mjs', '--provider', 'claude-fleet', '--model', 'qwen'
    ]);
    expect(() => piContainerArgs(env, 's1')).toThrow(/no model/);
  });
});
