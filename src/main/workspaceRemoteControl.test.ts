import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }));
const { sanitizeRemoteControl, remoteControlEnv } = await import('./workspaces.js');

describe('sanitizeRemoteControl', () => {
  it('keeps only an explicit opt-in on a container workspace', () => {
    expect(sanitizeRemoteControl('container', { enabled: true })).toEqual({ enabled: true });
    expect(sanitizeRemoteControl(undefined, { enabled: true, extra: 1 })).toEqual({ enabled: true });
    expect(sanitizeRemoteControl('container', { enabled: 'yes' })).toBeUndefined();
    expect(sanitizeRemoteControl('container', { enabled: false })).toBeUndefined();
    expect(sanitizeRemoteControl('container', null)).toBeUndefined();
    expect(sanitizeRemoteControl('local', { enabled: true })).toBeUndefined();
    expect(sanitizeRemoteControl('remote', { enabled: true })).toBeUndefined();
  });
});

describe('remoteControlEnv', () => {
  it('blanks the image DISABLE_TELEMETRY only when opted in', () => {
    expect(remoteControlEnv({ enabled: true })).toEqual(['DISABLE_TELEMETRY=']);
    expect(remoteControlEnv(undefined)).toEqual([]);
  });
});
