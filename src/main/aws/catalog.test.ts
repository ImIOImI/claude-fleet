import { describe, expect, it } from 'vitest';
import {
  assignedEntries,
  parseRoleArn,
  removeRole,
  renameInAssignment,
  roleUsage,
  sanitizeAwsRoleNames,
  sanitizeRoles,
  upsertRole,
  validateAssignment,
  validateRoleEntry
} from './catalog.js';

const ARN = 'arn:aws:iam::123456789012:role/fleet-ws-plan';
const role = (name: string, extra: Record<string, unknown> = {}) => ({ name, roleArn: ARN, region: 'us-east-1', durationSec: 3600, ...extra });

describe('validateRoleEntry', () => {
  it('refuses the reserved profile name default', () => {
    expect(() => validateRoleEntry({ name: 'Default', roleArn: 'arn:aws:iam::111122223333:role/x', region: 'us-east-1' })).toThrow(/reserved/);
  });
  it('accepts a valid entry and defaults the duration to 3600', () => {
    expect(validateRoleEntry({ name: 'tf-plan', roleArn: ARN, region: 'us-west-2' })).toEqual({
      name: 'tf-plan', roleArn: ARN, region: 'us-west-2', durationSec: 3600
    });
  });

  it('accepts role paths and other partitions', () => {
    expect(() => validateRoleEntry(role('a', { roleArn: 'arn:aws:iam::123456789012:role/team/sub/fleet-ws-x' }))).not.toThrow();
    expect(() => validateRoleEntry(role('a', { roleArn: 'arn:aws-us-gov:iam::123456789012:role/x' }))).not.toThrow();
  });

  it.each([
    [{ name: '-bad' }, /profile name/],
    [{ name: 'has space' }, /profile name/],
    [{ name: 'x'.repeat(65) }, /profile name/],
    [{ roleArn: 'arn:aws:iam::12345:role/x' }, /role ARN/],
    [{ roleArn: 'arn:aws:iam::123456789012:user/x' }, /role ARN/],
    [{ region: 'mars' }, /region/],
    [{ durationSec: 899 }, /duration/],
    [{ durationSec: 3601 }, /duration/],
    [{ durationSec: 1000.5 }, /duration/]
  ])('rejects %o', (patch, re) => {
    expect(() => validateRoleEntry(role('ok', patch))).toThrow(re);
  });
});

it('sanitizeRoles drops invalid entries and duplicate names', () => {
  expect(sanitizeRoles([role('a'), role('a', { region: 'us-west-2' }), { name: 'b' }, 'junk', role('c')]).map((r) => r.name)).toEqual(['a', 'c']);
  expect(sanitizeRoles(undefined)).toEqual([]);
});

it('parseRoleArn splits account and role name', () => {
  expect(parseRoleArn('arn:aws:iam::123456789012:role/path/fleet-ws-x')).toEqual({ accountId: '123456789012', roleName: 'fleet-ws-x' });
  expect(parseRoleArn('nope')).toBeNull();
});

it('sanitizeAwsRoleNames keeps valid names in order, deduped', () => {
  expect(sanitizeAwsRoleNames(['b', 'a', 'b', 3, '-x'])).toEqual(['b', 'a']);
  expect(sanitizeAwsRoleNames([])).toBeUndefined();
  expect(sanitizeAwsRoleNames('a')).toBeUndefined();
});

describe('upsertRole', () => {
  const roles = [validateRoleEntry(role('a')), validateRoleEntry(role('b'))];

  it('appends a new entry', () => {
    expect(upsertRole(roles, role('c'))).toEqual({ roles: [...roles, validateRoleEntry(role('c'))], rename: null });
  });

  it('refuses a duplicate name', () => {
    expect(() => upsertRole(roles, role('b'))).toThrow(/already exists/);
    expect(() => upsertRole(roles, role('b'), 'a')).toThrow(/already exists/);
  });

  it('edits in place and reports a rename', () => {
    const r = upsertRole(roles, role('a2', { region: 'eu-west-1' }), 'a');
    expect(r.roles.map((x) => x.name)).toEqual(['a2', 'b']);
    expect(r.rename).toEqual({ from: 'a', to: 'a2' });
    expect(upsertRole(roles, role('a', { durationSec: 900 }), 'a').rename).toBeNull();
  });

  it('refuses editing a missing entry', () => {
    expect(() => upsertRole(roles, role('z'), 'zz')).toThrow(/No AWS role/);
  });
});

describe('removeRole', () => {
  const roles = [validateRoleEntry(role('a')), validateRoleEntry(role('b'))];
  it('refuses while used', () => {
    const usage = roleUsage([{ awsRoles: ['a'] }, { awsRoles: ['a', 'b'] }, {}]);
    expect(usage.get('a')).toBe(2);
    expect(() => removeRole(roles, 'a', usage)).toThrow(/used by 2 workspaces/);
  });
  it('removes an unused entry', () => {
    expect(removeRole(roles, 'b', new Map()).map((r) => r.name)).toEqual(['a']);
  });
});

it('renameInAssignment keeps order and skips unaffected manifests', () => {
  expect(renameInAssignment(['x', 'a', 'y'], 'a', 'a2')).toEqual(['x', 'a2', 'y']);
  expect(renameInAssignment(['x'], 'a', 'a2')).toBeNull();
  expect(renameInAssignment(undefined, 'a', 'a2')).toBeNull();
});

describe('validateAssignment', () => {
  const roles = [validateRoleEntry(role('a')), validateRoleEntry(role('b'))];
  it('accepts catalog names in order', () => {
    expect(validateAssignment(['b', 'a'], roles)).toEqual(['b', 'a']);
    expect(validateAssignment([], roles)).toEqual([]);
  });
  it.each([[['c']], [['a', 'a']], ['a'], [[1]]])('rejects %o', (v) => {
    expect(() => validateAssignment(v, roles)).toThrow();
  });
});

it('assignedEntries follows assignment order and skips unknown names', () => {
  const roles = [validateRoleEntry(role('a')), validateRoleEntry(role('b'))];
  expect(assignedEntries(['b', 'gone', 'a'], roles).map((r) => r.name)).toEqual(['b', 'a']);
});
