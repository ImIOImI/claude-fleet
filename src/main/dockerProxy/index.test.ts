import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }));
vi.mock('../errorLog.js', () => ({ logError: vi.fn() }));
const { CONTAINER_DOCKER_HOST, containerDockerEnv, dockerSocketDir, dockerSocketPath, dockerTcpPort, dockerTransport, upstreamDockerSocket } =
  await import('./index.js');

describe('docker proxy transport', () => {
  it('uses the host daemon Unix socket and refuses a TCP daemon', () => {
    expect(upstreamDockerSocket({}, 'linux')).toBe('/var/run/docker.sock');
    expect(upstreamDockerSocket({ DOCKER_HOST: 'unix:///run/user/1000/docker.sock' }, 'darwin')).toBe('/run/user/1000/docker.sock');
    expect(upstreamDockerSocket({ DOCKER_HOST: 'tcp://10.0.0.1:2375' }, 'linux')).toBeNull();
  });

  it('uses the Docker Desktop named pipe on Windows', () => {
    expect(upstreamDockerSocket({}, 'win32')).toBe('\\\\.\\pipe\\docker_engine');
    expect(upstreamDockerSocket({ DOCKER_HOST: 'npipe:////./pipe/dockerDesktopLinuxEngine' }, 'win32')).toBe('\\\\.\\pipe\\dockerDesktopLinuxEngine');
    expect(upstreamDockerSocket({ DOCKER_HOST: 'tcp://localhost:2375' }, 'win32')).toBeNull();
    expect(upstreamDockerSocket({ DOCKER_HOST: 'npipe:////evil/pipe/x' }, 'win32')).toBeNull();
  });

  it('picks mTLS over loopback TCP on Windows only', () => {
    expect(dockerTransport('win32')).toBe('tcp');
    expect(dockerTransport('linux')).toBe('unix');
    expect(dockerTransport('darwin')).toBe('unix');
  });

  it('uses port 7072 unless overridden with a valid port', () => {
    expect(dockerTcpPort({})).toBe(7072);
    expect(dockerTcpPort({ CLAUDE_FLEET_DOCKER_TCP_PORT: '17072' })).toBe(17072);
    expect(dockerTcpPort({ CLAUDE_FLEET_DOCKER_TCP_PORT: '0' })).toBe(7072);
    expect(dockerTcpPort({ CLAUDE_FLEET_DOCKER_TCP_PORT: 'x' })).toBe(7072);
  });

  it('gives the container its endpoint env per transport', () => {
    expect(containerDockerEnv('unix', 7072)).toEqual(['DOCKER_HOST=unix:///run/fleet-docker/docker.sock', 'DOCKER_BUILDKIT=0']);
    expect(containerDockerEnv('tcp', 7072)).toEqual([
      'DOCKER_HOST=tcp://host.docker.internal:7072',
      'DOCKER_TLS_VERIFY=1',
      'DOCKER_CERT_PATH=/run/fleet-docker',
      'DOCKER_BUILDKIT=0'
    ]);
  });

  it('points a container behind the gateway at cf-gateway', () => {
    expect(containerDockerEnv('tcp', 7072, 'cf-gateway')[0]).toBe('DOCKER_HOST=tcp://cf-gateway:7072');
    expect(containerDockerEnv('unix', 7072, 'cf-gateway')[0]).toBe('DOCKER_HOST=unix:///run/fleet-docker/docker.sock');
  });

  it('keeps the per-workspace socket dir apart from the state dir', () => {
    expect(dockerSocketDir('/u', 'ID')).toBe('/u/docker/ID');
    expect(dockerSocketPath('/u', 'ID')).toBe('/u/docker/ID/docker.sock');
    expect(CONTAINER_DOCKER_HOST).toBe('unix:///run/fleet-docker/docker.sock');
  });
});
