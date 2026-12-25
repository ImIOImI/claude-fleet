import { describe, expect, it, vi } from 'vitest';
import { countOwned, removeOwnedObjects, stopOwnedContainers, type OwnedDocker } from './lifecycle';

const WS = '01JWORKSPACEAAAAAAAAAAAAAA';
const A = `sha256:${'a'.repeat(64)}`;
const B = `sha256:${'b'.repeat(64)}`;

function fake(): OwnedDocker & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    listContainers: vi.fn(async (o) => {
      calls.push(`list ${o.all} ${o.filters.label[0]}`);
      return o.all ? [{ Id: 'c1', State: 'running' }, { Id: 'c2', State: 'exited' }] : [{ Id: 'c1', State: 'running' }];
    }),
    stopContainer: vi.fn(async (id) => calls.push(`stop ${id}`)),
    removeContainer: vi.fn(async (id) => calls.push(`rm ${id}`)),
    listNetworks: vi.fn(async () => [{ Id: 'n1', Name: `fleet-${WS}` }, { Id: 'n2', Name: 'proj_default' }]),
    removeNetwork: vi.fn(async (id) => calls.push(`rmnet ${id}`)),
    listVolumes: vi.fn(async () => ({ Volumes: [{ Name: 'v1' }] })),
    removeVolume: vi.fn(async (n) => calls.push(`rmvol ${n}`)),
    removeImage: vi.fn(async (id) => {
      calls.push(`rmi ${id}`);
      if (id === B) throw new Error('in use');
    })
  };
}

describe('owned-object lifecycle', () => {
  it('filters by the owner label and stops only running containers', async () => {
    const d = fake();
    expect(await stopOwnedContainers(d, WS)).toEqual([]);
    expect(d.calls).toEqual([`list false claude-fleet.owner=${WS}`, 'stop c1']);
  });

  it('removes containers before networks and volumes, then built images only, collecting failures', async () => {
    const d = fake();
    const errors = await removeOwnedObjects(d, WS, [{ id: A, source: 'build' }, { id: B, source: 'build' }, { id: `sha256:${'c'.repeat(64)}`, source: 'pull' }]);
    expect(d.calls).toEqual([`list true claude-fleet.owner=${WS}`, 'rm c1', 'rm c2', 'rmnet n1', 'rmnet n2', 'rmvol v1', `rmi ${A}`, `rmi ${B}`]);
    expect(errors).toEqual(['Error: in use']);
  });

  it('counts owned objects', async () => {
    expect(await countOwned(fake(), WS)).toEqual({ containers: 2, networks: 2, volumes: 1 });
  });
});
