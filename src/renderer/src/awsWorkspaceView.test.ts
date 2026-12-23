import { describe, expect, it } from 'vitest';
import {
  addRole,
  ago,
  arnAccount,
  availableRoles,
  awsSignedOutBanner,
  formAwsRoles,
  hasAwsRoles,
  makeDefault,
  moveRole,
  railNames,
  railSession,
  removeRole,
  roleWhen,
  sameRoles
} from './awsWorkspaceView';

const M = 60_000;

describe('role list edits', () => {
  it('adds once, removes, and makes a role the default', () => {
    expect(addRole(['a'], 'b')).toEqual(['a', 'b']);
    expect(addRole(['a', 'b'], 'a')).toEqual(['a', 'b']);
    expect(removeRole(['a', 'b'], 'a')).toEqual(['b']);
    expect(makeDefault(['a', 'b', 'c'], 'c')).toEqual(['c', 'a', 'b']);
    expect(makeDefault(['a', 'b'], 'z')).toEqual(['a', 'b']);
  });

  it('moves by index and ignores out-of-range moves', () => {
    expect(moveRole(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(moveRole(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(moveRole(['a', 'b'], 0, 5)).toEqual(['a', 'b']);
  });

  it('compares order-sensitively, treating undefined as empty', () => {
    expect(sameRoles(undefined, [])).toBe(true);
    expect(sameRoles(['a', 'b'], ['b', 'a'])).toBe(false);
  });

  it('lists unassigned catalog roles in catalog order', () => {
    const cat = [{ name: 'x' }, { name: 'y' }, { name: 'z' }];
    expect(availableRoles(cat, ['y']).map((r) => r.name)).toEqual(['x', 'z']);
  });

  it('reads the account from a role ARN', () => {
    expect(arnAccount('arn:aws:iam::222233334444:role/fleet-ws-tf-plan')).toBe('222233334444');
    expect(arnAccount('nope')).toBe('');
  });
});

describe('rail labels', () => {
  it('formats relative times', () => {
    expect(ago(1000, 1000 + 30_000)).toBe('just now');
    expect(ago(0, 2 * M)).toBe('2m ago');
    expect(ago(0, 125 * M)).toBe('2h ago');
    expect(ago(0, 49 * 60 * M)).toBe('2d ago');
  });

  it('signed in: last use', () => {
    expect(roleWhen({ lastUsedAt: 0, credsExpireAt: 60 * M }, true, 2 * M)).toEqual({ text: 'used 2m ago', stale: false });
    expect(roleWhen({ lastUsedAt: null, credsExpireAt: null }, true, 0)).toEqual({ text: 'not used yet', stale: false });
  });

  it('signed out: credentials left, or expired', () => {
    expect(roleWhen({ lastUsedAt: 0, credsExpireAt: 30 * M }, false, 9 * M)).toEqual({ text: 'creds 21m left', stale: true });
    expect(roleWhen({ lastUsedAt: 0, credsExpireAt: 5 * M }, false, 9 * M)).toEqual({ text: 'expired', stale: true });
    expect(roleWhen({ lastUsedAt: null, credsExpireAt: null }, false, 0)).toEqual({ text: 'not used yet', stale: true });
  });

  it('shows the session time left, or signed out', () => {
    expect(railSession(null, 0)).toBeNull();
    expect(railSession({ configured: true, signedIn: false, sessionExpiresAt: null }, 0)).toEqual({ text: 'signed out', signedIn: false });
    expect(railSession({ configured: false, signedIn: false, sessionExpiresAt: null }, 0)).toEqual({ text: 'not set up', signedIn: false });
    expect(railSession({ configured: true, signedIn: true, sessionExpiresAt: 462 * M }, 0)).toEqual({ text: '7h 42m', signedIn: true });
    expect(railSession({ configured: true, signedIn: true, sessionExpiresAt: null }, 0)).toEqual({ text: 'signed in', signedIn: true });
  });
});

describe('AWS signed-out banner', () => {
  const ws = (over: Record<string, unknown> = {}) => ({ kind: 'container', state: 'running', awsRoles: ['a'], ...over });

  it('shows when configured, signed out and a live container workspace has roles', () => {
    expect(awsSignedOutBanner({ configured: true, signedIn: false }, [ws(), ws({ state: 'stopped' })])).toBe(
      'AWS session ended. 2 workspaces use AWS roles.'
    );
    expect(awsSignedOutBanner({ configured: true, signedIn: false }, [ws()])).toBe('AWS session ended. 1 workspace uses AWS roles.');
  });

  it('hides when signed in, not configured, or no live workspace has roles', () => {
    expect(awsSignedOutBanner(null, [ws()])).toBeNull();
    expect(awsSignedOutBanner({ configured: true, signedIn: true }, [ws()])).toBeNull();
    expect(awsSignedOutBanner({ configured: false, signedIn: false }, [ws()])).toBeNull();
    expect(
      awsSignedOutBanner({ configured: true, signedIn: false }, [ws({ state: 'deleted' }), ws({ awsRoles: [] }), ws({ kind: 'local' })])
    ).toBeNull();
  });

  it('hasAwsRoles is container-only', () => {
    expect(hasAwsRoles(ws())).toBe(true);
    expect(hasAwsRoles(ws({ kind: 'remote' }))).toBe(false);
    expect(hasAwsRoles(null)).toBe(false);
  });
});

describe('formAwsRoles', () => {
  it('create always sends the list, including a clone\'s unchanged roles', () => {
    expect(formAwsRoles('create', ['a'], ['a'])).toEqual(['a']);
    expect(formAwsRoles('create', [], [])).toEqual([]);
  });

  it('edit sends only a change, so an untouched form cannot revert a rail write', () => {
    expect(formAwsRoles('edit', ['a'], ['a'])).toBeUndefined();
    expect(formAwsRoles('edit', ['a', 'b'], ['b', 'a'])).toEqual(['b', 'a']);
    expect(formAwsRoles('edit', ['a'], [])).toEqual([]);
  });
});

describe('railNames', () => {
  it('is null until rows for this workspace load, so a write never starts from an empty list', () => {
    expect(railNames(null, 'w1')).toBeNull();
    expect(railNames({ workspaceId: 'w0', rows: [{ name: 'x' }] }, 'w1')).toBeNull();
    expect(railNames({ workspaceId: 'w1', rows: [{ name: 'a' }, { name: 'b' }] }, 'w1')).toEqual(['a', 'b']);
  });
});
