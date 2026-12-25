// Objects a workspace created through its Docker proxy, stopped with the
// workspace and removed with it (D222). The dockerode surface is injected.

import { OWNER_LABEL } from '../workspaceNetwork.js';
import type { OwnedImage } from './images.js';

export interface OwnedDocker {
  listContainers(opts: { all: boolean; filters: { label: string[] } }): Promise<{ Id: string; State?: string }[]>;
  stopContainer(id: string): Promise<unknown>;
  removeContainer(id: string): Promise<unknown>;
  listNetworks(opts: { filters: { label: string[] } }): Promise<{ Id: string; Name: string }[]>;
  removeNetwork(id: string): Promise<unknown>;
  listVolumes(opts: { filters: { label: string[] } }): Promise<{ Volumes?: { Name: string }[] | null }>;
  removeVolume(name: string): Promise<unknown>;
  removeImage(id: string): Promise<unknown>;
}

const ownerFilter = (id: string) => ({ label: [`${OWNER_LABEL}=${id}`] });

async function settle(tasks: Promise<unknown>[]): Promise<string[]> {
  const results = await Promise.allSettled(tasks);
  return results.flatMap((r) => (r.status === 'rejected' ? [String(r.reason)] : []));
}

export interface OwnedCounts {
  containers: number;
  networks: number;
  volumes: number;
}

export async function countOwned(d: OwnedDocker, id: string): Promise<OwnedCounts> {
  const [containers, networks, volumes] = await Promise.all([
    d.listContainers({ all: true, filters: ownerFilter(id) }),
    d.listNetworks({ filters: ownerFilter(id) }),
    d.listVolumes({ filters: ownerFilter(id) })
  ]);
  return { containers: containers.length, networks: networks.length, volumes: volumes.Volumes?.length ?? 0 };
}

/** Stops every running container the workspace owns; returns failure messages. */
export async function stopOwnedContainers(d: OwnedDocker, id: string): Promise<string[]> {
  const running = (await d.listContainers({ all: false, filters: ownerFilter(id) })).filter((c) => c.State !== 'exited');
  return settle(running.map((c) => d.stopContainer(c.Id)));
}

/** Removes owned containers, then networks and volumes, then images the workspace built. */
export async function removeOwnedObjects(d: OwnedDocker, id: string, images: OwnedImage[]): Promise<string[]> {
  const containers = await d.listContainers({ all: true, filters: ownerFilter(id) });
  const errors = await settle(containers.map((c) => d.removeContainer(c.Id)));
  const [networks, volumes] = await Promise.all([d.listNetworks({ filters: ownerFilter(id) }), d.listVolumes({ filters: ownerFilter(id) })]);
  errors.push(...(await settle([...networks.map((n) => d.removeNetwork(n.Id)), ...(volumes.Volumes ?? []).map((v) => d.removeVolume(v.Name))])));
  errors.push(...(await settle(images.filter((i) => i.source === 'build').map((i) => d.removeImage(i.id)))));
  return errors;
}
