import { describe, expect, it, vi } from 'vitest';
import { AWS_ROLE_CHANNELS, registerAwsRolesIpc } from './awsRolesIpc.js';
import type { AwsRoles } from './awsRoles.js';

function setup() {
  const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
  const svc = {
    listRoles: vi.fn(async () => [{ name: 'p', roleArn: 'arn', region: 'us-east-1', durationSec: 3600, usedBy: 1 }]),
    putRole: vi.fn(async () => undefined),
    deleteRole: vi.fn(async () => undefined),
    setWorkspaceRoles: vi.fn(async () => undefined),
    workspaceRoles: vi.fn(async () => []),
    refreshWorkspace: vi.fn(async () => undefined)
  };
  registerAwsRolesIpc({ handle: (c, fn) => handlers.set(c, fn) }, svc as unknown as AwsRoles);
  const invoke = (c: string, ...a: unknown[]) => Promise.resolve().then(() => handlers.get(c)!({}, ...a));
  return { handlers, svc, invoke };
}

it('registers every channel', () => {
  expect([...setup().handlers.keys()].sort()).toEqual([...AWS_ROLE_CHANNELS].sort());
});

describe('aws:putRole', () => {
  it('forwards only the role fields and returns the catalog', async () => {
    const { svc, invoke } = setup();
    const out = await invoke('aws:putRole', { name: 'p', roleArn: 'a', region: 'r', durationSec: 900, extra: 1, __proto__: { x: 1 } }, 'old');
    expect(svc.putRole).toHaveBeenCalledWith({ name: 'p', roleArn: 'a', region: 'r', durationSec: 900 }, 'old');
    expect(out).toHaveLength(1);
  });
  it('rejects a non-object role and a non-string previous name', async () => {
    const { invoke } = setup();
    await expect(invoke('aws:putRole', 'x')).rejects.toThrow(/invalid AWS role/);
    await expect(invoke('aws:putRole', {}, 3)).rejects.toThrow(/invalid AWS role name/);
  });
});

describe('workspace channels', () => {
  it('validate the workspace id', async () => {
    const { svc, invoke } = setup();
    await expect(invoke('aws:setWorkspaceRoles', 'identity:aws', [])).rejects.toThrow();
    await expect(invoke('aws:workspaceRoles', '')).rejects.toThrow();
    await expect(invoke('aws:workspaceRoles', '__proto__')).rejects.toThrow();
    expect(svc.setWorkspaceRoles).not.toHaveBeenCalled();
    await invoke('aws:setWorkspaceRoles', 'W1', ['p']);
    expect(svc.setWorkspaceRoles).toHaveBeenCalledWith('W1', ['p']);
  });
});
