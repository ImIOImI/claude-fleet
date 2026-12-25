import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }));
vi.mock('../errorLog.js', () => ({ logError: vi.fn() }));
const { CONTAINER_DOCKER_HOST, dockerSocketDir, dockerSocketPath, upstreamDockerSocket } = await import('./index.js');

describe('docker proxy transport', () => {
  it('uses the host daemon Unix socket and refuses a TCP daemon', () => {
    expect(upstreamDockerSocket({})).toBe('/var/run/docker.sock');
    expect(upstreamDockerSocket({ DOCKER_HOST: 'unix:///run/user/1000/docker.sock' })).toBe('/run/user/1000/docker.sock');
    expect(upstreamDockerSocket({ DOCKER_HOST: 'tcp://10.0.0.1:2375' })).toBeNull();
  });

  it('keeps the per-workspace socket dir apart from the state dir', () => {
    expect(dockerSocketDir('/u', 'ID')).toBe('/u/docker/ID');
    expect(dockerSocketPath('/u', 'ID')).toBe('/u/docker/ID/docker.sock');
    expect(CONTAINER_DOCKER_HOST).toBe('unix:///run/fleet-docker/docker.sock');
  });
});
