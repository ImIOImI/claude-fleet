import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAwsRoles, type AwsRolesManifest } from './awsRoles.js';
import type { AwsRoleEntry } from './aws/types.js';

const role = (name: string, extra: Partial<AwsRoleEntry> = {}): AwsRoleEntry => ({
  name, roleArn: `arn:aws:iam::123456789012:role/fleet-ws-${name}`, region: 'us-east-1', durationSec: 3600, ...extra
});

let roles: AwsRoleEntry[];
let manifests: Map<string, AwsRolesManifest>;
let files: Map<string, string[]>;
let changed: number;
let svc: ReturnType<typeof createAwsRoles<AwsRolesManifest>>;

beforeEach(() => {
  roles = [role('plan'), role('ro'), role('spare')];
  manifests = new Map([
    ['A', { id: 'A', kind: 'container', awsRoles: ['plan', 'ro'] }],
    ['B', { id: 'B', kind: 'container', awsRoles: ['ro'] }],
    ['C', { id: 'C', kind: 'container' }],
    ['L', { id: 'L', kind: 'local', awsRoles: ['plan'] }]
  ]);
  files = new Map();
  changed = 0;
  svc = createAwsRoles({
    getRoles: async () => roles.map((r) => ({ ...r })),
    setRoles: async (r) => { roles = r; },
    listManifests: async () => [...manifests.values()],
    readManifest: async (id) => manifests.get(id) ?? null,
    writeManifest: async (m) => { manifests.set(m.id, m); },
    writeFiles: async (id, r) => { files.set(id, r.map((x) => `${x.name}@${x.region}`)); },
    profileUsage: (id, p) => (id === 'A' && p === 'ro' ? { lastUsedAt: 5, credsExpireAt: 9 } : { lastUsedAt: null, credsExpireAt: null }),
    onChanged: () => { changed++; }
  });
});

it('lists the catalog with container usage counts', async () => {
  expect((await svc.listRoles()).map((r) => [r.name, r.usedBy])).toEqual([['plan', 1], ['ro', 2], ['spare', 0]]);
});

describe('putRole', () => {
  it('adds an entry', async () => {
    await svc.putRole(role('new'));
    expect(roles.map((r) => r.name)).toEqual(['plan', 'ro', 'spare', 'new']);
    expect(changed).toBe(1);
  });

  it('renames across every manifest and rewrites their files', async () => {
    await svc.putRole(role('read-only'), 'ro');
    expect(roles.map((r) => r.name)).toEqual(['plan', 'read-only', 'spare']);
    expect(manifests.get('A')?.awsRoles).toEqual(['plan', 'read-only']);
    expect(manifests.get('B')?.awsRoles).toEqual(['read-only']);
    expect(manifests.get('L')?.awsRoles).toEqual(['plan']);
    expect(files.get('A')).toEqual(['plan@us-east-1', 'read-only@us-east-1']);
    expect(files.get('B')).toEqual(['read-only@us-east-1']);
    expect(files.has('C')).toBe(false);
  });

  it('rewrites the files of workspaces using an edited entry', async () => {
    await svc.putRole(role('plan', { region: 'eu-west-1' }), 'plan');
    expect(files.get('A')).toEqual(['plan@eu-west-1', 'ro@us-east-1']);
    expect(files.has('B')).toBe(false);
  });

  it('refuses invalid entries without writing', async () => {
    await expect(svc.putRole(role('ro'))).rejects.toThrow(/already exists/);
    await expect(svc.putRole({ name: 'x', roleArn: 'nope', region: 'us-east-1' })).rejects.toThrow(/ARN/);
    expect(roles).toHaveLength(3);
    expect(changed).toBe(0);
  });
});

describe('deleteRole', () => {
  it('refuses while any container workspace uses it', async () => {
    await expect(svc.deleteRole('ro')).rejects.toThrow(/used by 2 workspaces/);
    expect(roles).toHaveLength(3);
  });
  it('deletes an unused entry', async () => {
    await svc.deleteRole('spare');
    expect(roles.map((r) => r.name)).toEqual(['plan', 'ro']);
  });
});

describe('setWorkspaceRoles', () => {
  it('writes the manifest order and the config', async () => {
    await svc.setWorkspaceRoles('C', ['spare', 'plan']);
    expect(manifests.get('C')?.awsRoles).toEqual(['spare', 'plan']);
    expect(files.get('C')).toEqual(['spare@us-east-1', 'plan@us-east-1']);
    expect(changed).toBe(1);
  });

  it('clears to undefined and writes a header-only config', async () => {
    await svc.setWorkspaceRoles('B', []);
    expect(manifests.get('B')?.awsRoles).toBeUndefined();
    expect(files.get('B')).toEqual([]);
  });

  it('refuses unknown names, other kinds and missing workspaces', async () => {
    await expect(svc.setWorkspaceRoles('C', ['nope'])).rejects.toThrow(/No AWS role/);
    await expect(svc.setWorkspaceRoles('L', ['plan'])).rejects.toThrow(/container/);
    await expect(svc.setWorkspaceRoles('Z', [])).rejects.toThrow(/No such workspace/);
    expect(files.size).toBe(0);
  });
});

it('workspaceRoles returns rail rows in order with usage', async () => {
  expect(await svc.workspaceRoles('A')).toEqual([
    { name: 'plan', accountId: '123456789012', roleName: 'fleet-ws-plan', isDefault: true, lastUsedAt: null, credsExpireAt: null },
    { name: 'ro', accountId: '123456789012', roleName: 'fleet-ws-ro', isDefault: false, lastUsedAt: 5, credsExpireAt: 9 }
  ]);
  expect(await svc.workspaceRoles('L')).toEqual([]);
});

it('refreshWorkspace writes container workspaces only', async () => {
  await svc.refreshWorkspace('A');
  await svc.refreshWorkspace('C');
  await svc.refreshWorkspace('L');
  expect([...files.keys()]).toEqual(['A', 'C']);
  expect(files.get('C')).toEqual([]);
});

it('serializes concurrent writes', async () => {
  const order: string[] = [];
  const slowSet = vi.fn(async (r: AwsRoleEntry[]) => {
    await new Promise((res) => setTimeout(res, 20));
    roles = r;
    order.push(r.map((x) => x.name).join(','));
  });
  const s = createAwsRoles({
    getRoles: async () => roles.map((r) => ({ ...r })),
    setRoles: slowSet,
    listManifests: async () => [],
    readManifest: async () => null,
    writeManifest: async () => undefined,
    writeFiles: async () => undefined,
    profileUsage: () => ({ lastUsedAt: null, credsExpireAt: null }),
    onChanged: () => undefined
  });
  await Promise.all([s.putRole(role('x')), s.putRole(role('y'))]);
  expect(roles.map((r) => r.name)).toEqual(['plan', 'ro', 'spare', 'x', 'y']);
  expect(order).toHaveLength(2);
});
