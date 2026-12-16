// attachPty for a workspace whose agent is Pi instead of claude-code.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { PtyProc, SpawnPty } from './localSessions.js';

const USER_DATA = join(tmpdir(), `cf-local-pi-${process.pid}`);

vi.mock('electron', () => ({
  app: { getPath: () => USER_DATA, getVersion: () => '0.0.0-test' },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString()
  }
}));

vi.mock('./vault.js', () => ({ resolveWorkspaceEnv: async () => ({}) }));
const endpoint = vi.hoisted(() => ({ deleted: false }));
vi.mock('./endpoints.js', () => ({
  endpointEnv: async () =>
    endpoint.deleted ? {} : { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8099', ANTHROPIC_MODEL: 'qwen4-35b', ANTHROPIC_AUTH_TOKEN: 'claude-fleet' },
  getEndpoint: async () => ({ contextLength: 65536 })
}));
vi.mock('node-pty', () => ({}));
vi.mock('./db.js', () => ({
  recordBrokerSessionMapping: async () => ({ mode: 'committed', previous: null }),
  recordUsageEvent: async () => {},
  lookupResumableBrokerSession: async () => null
}));
vi.mock('./errorLog.js', () => ({ logError: () => {} }));
vi.mock('./mirrorPolicy.js', () => ({ learnMapping: () => {} }));
vi.mock('./claims/retention.js', () => ({ ensureLocalRetentionSettings: async () => undefined }));
vi.mock('./claudeResolve.js', async (orig) => ({
  ...(await orig<typeof import('./claudeResolve.js')>()),
  findClaude: async () => '/usr/bin/claude'
}));

const local = await import('./local.js');
const { _resetForTest: resetSessions } = await import('./localSessions.js');
const { readWorkspaceManifest, sanitizeHarness, writeWorkspaceManifest } = await import('./workspaces.js');
const { hostLocalProjectsDir } = await import('./paths.js');

const WS_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

const spawned: Parameters<SpawnPty>[0][] = [];
const fakeSpawn: SpawnPty = (opts) => {
  spawned.push(opts);
  const proc: PtyProc = {
    pid: 1234,
    write: () => {},
    resize: () => {},
    kill: () => {},
    onData: () => {},
    onExit: () => {}
  };
  return proc;
};

beforeEach(async () => {
  local._resetForTest();
  resetSessions();
  local._setSpawnForTest(fakeSpawn);
  local._setResumeLookupTimeoutForTest(3000);
  spawned.length = 0;
  endpoint.deleted = false;
  vi.stubEnv('CLAUDE_FLEET_LOCAL_PI_BIN', '/opt/bin/pi');
  await rm(USER_DATA, { recursive: true, force: true });
  await mkdir(join(USER_DATA, 'state'), { recursive: true });
  await writeWorkspaceManifest({
    id: WS_ID,
    name: 'ws',
    labels: [],
    workspaceRoot: '/home/user/project',
    workspaceSubdir: '',
    kind: 'local',
    authMode: 'endpoint',
    endpointId: 'ep1',
    harness: 'pi',
    env: { plain: {}, secretKeys: [] },
    mirror: { default: 'on', cleanup: 'delete' },
    createdAt: 1,
    lastUsedAt: 1
  });
});

afterEach(async () => {
  local._setSpawnForTest();
  vi.unstubAllEnvs();
  await rm(USER_DATA, { recursive: true, force: true });
});

describe('attachPty with the Pi agent', () => {
  it("spawns pi with fleet's extension and none of claude's flags", async () => {
    await local.attachPty(WS_ID, 'tab', 120, 40);
    const { file, args, env } = spawned[0];
    expect(file).toBe('/opt/bin/pi');
    expect(args[0]).toBe('--session-id');
    expect(args).toEqual(expect.arrayContaining(['--provider', 'claude-fleet', '--model', 'qwen4-35b']));
    expect(args).not.toContain('--mcp-config');
    expect(args).not.toContain('--settings');
    expect(await readFile(args[args.indexOf('-e') + 1], 'utf8')).toContain('export default function fleetExtension');
    expect(env.CLAUDE_FLEET_TRANSCRIPT_DIR).toBe(hostLocalProjectsDir('/home/user/project'));
    expect(env.CLAUDE_FLEET_CONTEXT_LENGTH).toBe('65536');
  });

  it('resumes into the same session id', async () => {
    await local.attachPty(WS_ID, 'tab', 120, 40, 'old-session');
    expect(spawned[0].args.slice(0, 2)).toEqual(['--session-id', 'old-session']);
  });

  it('says so when the endpoint was deleted, instead of starting Pi on another provider', async () => {
    endpoint.deleted = true;
    await expect(local.attachPty(WS_ID, 'tab', 120, 40)).rejects.toThrow(/endpoint was deleted/);
    expect(spawned).toHaveLength(0);
  });
});

describe('harness in the manifest', () => {
  it('round-trips', async () => {
    expect((await readWorkspaceManifest(WS_ID))?.harness).toBe('pi');
  });
  it('is kept only for local and container workspaces on an endpoint', () => {
    expect(sanitizeHarness('pi', { kind: 'local', authMode: 'endpoint' })).toBe('pi');
    expect(sanitizeHarness('pi', { kind: 'container', authMode: 'endpoint' })).toBe('pi');
    expect(sanitizeHarness('pi', { kind: 'remote', authMode: 'endpoint' })).toBeUndefined();
    expect(sanitizeHarness('pi', { kind: 'local', authMode: 'oauth' })).toBeUndefined();
    expect(sanitizeHarness('nope', { kind: 'local', authMode: 'endpoint' })).toBeUndefined();
  });
});
