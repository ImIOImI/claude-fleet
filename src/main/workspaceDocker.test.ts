import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }));
const { sanitizeDocker } = await import('./workspaces.js');

describe('sanitizeDocker', () => {
  it('keeps only an explicit opt-in on a container workspace', () => {
    expect(sanitizeDocker('container', { enabled: true })).toEqual({ enabled: true });
    expect(sanitizeDocker(undefined, { enabled: true, extra: 1 })).toEqual({ enabled: true });
    expect(sanitizeDocker('container', { enabled: 'yes' })).toBeUndefined();
    expect(sanitizeDocker('container', { enabled: false })).toBeUndefined();
    expect(sanitizeDocker('container', null)).toBeUndefined();
    expect(sanitizeDocker('local', { enabled: true })).toBeUndefined();
    expect(sanitizeDocker('remote', { enabled: true })).toBeUndefined();
  });
});
