import { describe, expect, it, vi } from 'vitest';
import { FakeDocker } from './__fixtures__/fakeDocker';
import { GATEWAY_IMAGE } from './constants';
import { ensureGatewayContainer, ensureGatewayImage, gatewayContainerSpec, type GatewaySpecInput } from './lifecycle';

const base: GatewaySpecInput = { image: GATEWAY_IMAGE, windows: false, linux: true, uid: 1000, gid: 1000, runDir: '/ud/gateway/run', tlsDir: '/ud/gateway/tls' };

describe('gatewayContainerSpec', () => {
  it('runs unprivileged on fleet-egress with a read-only root, the Unix control socket and the link certs', () => {
    const s = gatewayContainerSpec(base);
    expect(s.name).toBe('cf-gateway');
    expect(s.User).toBe('1000:1000');
    expect(s.Env).toEqual(['GATEKEEPER_CONTROL=unix:/run/gatekeeper/control.sock']);
    expect(s.Labels['claude-fleet.role']).toBe('gateway');
    expect(s.HostConfig).toMatchObject({
      NetworkMode: 'fleet-egress',
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      RestartPolicy: { Name: 'unless-stopped' },
      Binds: ['/ud/gateway/run:/run/gatekeeper:rw', '/ud/gateway/tls:/etc/gatekeeper/tls:ro'],
      Tmpfs: { '/var/lib/gatekeeper': 'rw,size=64m', '/tmp': 'rw,size=64m' },
      ExtraHosts: ['host.docker.internal:host-gateway']
    });
    expect((s.HostConfig as { CapAdd?: unknown }).CapAdd).toBeUndefined();
    expect((s.HostConfig as { Privileged?: unknown }).Privileged).toBeUndefined();
    expect(s.HostConfig.PortBindings).toBeUndefined();
  });

  it('on Windows publishes control 7074→9443 and broker 7073 on loopback only, with certs read-only', () => {
    const s = gatewayContainerSpec({ ...base, windows: true, linux: false });
    expect(s.Env).toEqual(['GATEKEEPER_CONTROL=tls:0.0.0.0:9443']);
    expect(s.HostConfig.PortBindings).toEqual({
      '9443/tcp': [{ HostIp: '127.0.0.1', HostPort: '7074' }],
      '7073/tcp': [{ HostIp: '127.0.0.1', HostPort: '7073' }]
    });
    expect(s.ExposedPorts).toEqual({ '9443/tcp': {}, '7073/tcp': {} });
    expect(s.HostConfig.Binds).toEqual(['/ud/gateway/tls:/etc/gatekeeper/tls:ro']);
    expect((s.HostConfig as { ExtraHosts?: unknown }).ExtraHosts).toBeUndefined();
  });
});

describe('ensureGatewayImage', () => {
  it('pulls and returns the new id', async () => {
    const d = new FakeDocker();
    d.pullResult = 'sha256:new';
    expect(await ensureGatewayImage(d, GATEWAY_IMAGE, () => {}, () => {})).toBe('sha256:new');
  });

  it('falls back to a cached image on a failed pull, and reports it', async () => {
    const d = new FakeDocker();
    d.images.set(GATEWAY_IMAGE, 'sha256:old');
    d.pullError = new Error('manifest unknown');
    const onErr = vi.fn();
    expect(await ensureGatewayImage(d, GATEWAY_IMAGE, () => {}, onErr)).toBe('sha256:old');
    expect(onErr).toHaveBeenCalledWith(d.pullError, true);
  });

  it('throws when the pull fails and nothing is cached', async () => {
    const d = new FakeDocker();
    d.pullError = new Error('denied');
    await expect(ensureGatewayImage(d, GATEWAY_IMAGE, () => {}, () => {})).rejects.toThrow('denied');
  });
});

describe('ensureGatewayContainer', () => {
  it('creates the egress network and the container, then reuses it', async () => {
    const d = new FakeDocker();
    d.images.set(GATEWAY_IMAGE, 'sha256:a');
    const first = await ensureGatewayContainer(d, base, 'sha256:a');
    expect(first.created).toBe(true);
    expect(d.networks.has('fleet-egress')).toBe(true);
    expect(d.containers.get('cf-gateway')?.State?.Running).toBe(true);
    const second = await ensureGatewayContainer(d, base, 'sha256:a');
    expect(second).toEqual({ id: first.id, name: 'cf-gateway', created: false });
  });

  it('recreates when the image id or pinned ref changes', async () => {
    const d = new FakeDocker();
    d.images.set(GATEWAY_IMAGE, 'sha256:a');
    const first = await ensureGatewayContainer(d, base, 'sha256:a');
    d.images.set(GATEWAY_IMAGE, 'sha256:b');
    const second = await ensureGatewayContainer(d, base, 'sha256:b');
    expect(second.created).toBe(true);
    expect(second.id).not.toBe(first.id);
    const other = 'ghcr.io/imioimi/claude-fleet/gateway:9.9.9';
    d.images.set(other, 'sha256:b');
    const third = await ensureGatewayContainer(d, { ...base, image: other }, 'sha256:b');
    expect(third.created).toBe(true);
  });

  it('starts a stopped gateway without recreating it', async () => {
    const d = new FakeDocker();
    d.images.set(GATEWAY_IMAGE, 'sha256:a');
    const first = await ensureGatewayContainer(d, base, 'sha256:a');
    d.containers.get('cf-gateway')!.State = { Running: false };
    const again = await ensureGatewayContainer(d, base, 'sha256:a');
    expect(again).toEqual({ id: first.id, name: 'cf-gateway', created: false });
    expect(d.containers.get('cf-gateway')?.State?.Running).toBe(true);
  });

  it('refuses a foreign container named cf-gateway', async () => {
    const d = new FakeDocker();
    d.addContainer('cf-gateway');
    await expect(ensureGatewayContainer(d, base, 'sha256:a')).rejects.toThrow(/isn't the claude-fleet gateway/);
  });
});
