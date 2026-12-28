// In-memory stand-in for the dockerode surface the gateway modules use.

import type { GatewayContainerInfo, GatewayContainerSpec, GatewayDocker } from '../lifecycle';
import type { GatewayNetworkSpec, InspectedNetwork } from '../networks';

type Net = InspectedNetwork & { Name: string; Subnet?: string; next: number; Aliases: Record<string, string[]> };

function err(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

export class FakeDocker implements GatewayDocker {
  networks = new Map<string, Net>();
  containers = new Map<string, GatewayContainerInfo & { Name: string; spec?: GatewayContainerSpec }>();
  images = new Map<string, string>();
  pulls: string[] = [];
  pullError: Error | null = null;
  pullResult: string | null = null;
  calls: string[] = [];
  private seq = 0;

  addContainer(name: string, id = `c${++this.seq}`): string {
    this.containers.set(name, { Id: id, Name: `/${name}`, Image: 'img', State: { Running: true }, Config: { Labels: {} }, NetworkSettings: { Networks: {} } });
    return id;
  }

  private byId(id: string) {
    for (const c of this.containers.values()) if (c.Id === id) return c;
    return undefined;
  }

  async listNetworks() {
    return [...this.networks.values()].map((n) => ({ IPAM: { Config: n.Subnet ? [{ Subnet: n.Subnet }] : [] } }));
  }

  async inspectNetwork(name: string): Promise<InspectedNetwork> {
    const n = this.networks.get(name);
    if (!n) throw err(404, `network ${name} not found`);
    return { Id: n.Id, Labels: n.Labels, Internal: n.Internal, Containers: { ...n.Containers } };
  }

  async createNetwork(spec: GatewayNetworkSpec) {
    this.calls.push(`createNetwork ${spec.Name}`);
    if (this.networks.has(spec.Name)) throw err(409, 'exists');
    this.networks.set(spec.Name, {
      Id: `n-${spec.Name}`, Name: spec.Name, Labels: spec.Labels, Internal: spec.Internal, Containers: {},
      Subnet: spec.IPAM?.Config[0]?.Subnet, next: 2, Aliases: {}
    });
  }

  async connectNetwork(name: string, containerId: string, opts?: { aliases?: string[]; ipv4?: string }) {
    this.calls.push(`connect ${name} ${containerId}${opts?.aliases ? ` ${opts.aliases.join(',')}` : ''}${opts?.ipv4 ? ` @${opts.ipv4}` : ''}`);
    const n = this.networks.get(name);
    if (!n) throw err(404, 'no network');
    const c = this.byId(containerId);
    if (n.Containers![containerId]) throw err(403, 'already attached');
    const base = (n.Subnet ?? '172.30.0.0/24').split('/')[0].split('.').slice(0, 3).join('.');
    const taken = new Set(Object.values(n.Containers!).map((x) => x.IPv4Address?.split('/')[0]));
    if (opts?.ipv4 && taken.has(opts.ipv4)) throw err(400, 'address in use');
    const ip = opts?.ipv4 ?? `${base}.${n.next++}`;
    n.Containers![containerId] = { Name: c?.Name.slice(1), IPv4Address: `${ip}/24` };
    n.Aliases[containerId] = opts?.aliases ?? [];
    if (c) c.NetworkSettings!.Networks![name] = { IPAddress: ip, Aliases: opts?.aliases ?? [] };
  }

  async disconnectNetwork(name: string, containerId: string) {
    this.calls.push(`disconnect ${name} ${containerId}`);
    const n = this.networks.get(name);
    if (!n || !n.Containers![containerId]) throw err(404, 'not attached');
    delete n.Containers![containerId];
    const c = this.byId(containerId);
    if (c) delete c.NetworkSettings!.Networks![name];
  }

  async removeNetwork(name: string) {
    this.calls.push(`removeNetwork ${name}`);
    const n = this.networks.get(name);
    if (!n) throw err(404, 'missing');
    if (Object.keys(n.Containers ?? {}).length) throw err(403, 'has active endpoints');
    this.networks.delete(name);
  }

  async inspectContainer(name: string) {
    const c = this.containers.get(name) ?? this.byId(name);
    return c ? structuredClone(c) : null;
  }

  async localImageId(ref: string) {
    return this.images.get(ref);
  }

  async pull(ref: string) {
    this.pulls.push(ref);
    if (this.pullError) throw this.pullError;
    if (this.pullResult) this.images.set(ref, this.pullResult);
  }

  async createContainer(spec: GatewayContainerSpec) {
    this.calls.push(`createContainer ${spec.name}`);
    if (this.containers.has(spec.name)) throw err(409, 'name in use');
    const id = `c${++this.seq}`;
    this.containers.set(spec.name, {
      Id: id, Name: `/${spec.name}`, Image: this.images.get(spec.Image) ?? 'unknown', State: { Running: false },
      Config: { Labels: spec.Labels }, NetworkSettings: { Networks: {} }, spec
    });
    await this.connectNetwork(spec.HostConfig.NetworkMode, id).catch(() => undefined);
    return { id };
  }

  async startContainer(id: string) {
    this.calls.push(`start ${id}`);
    const c = this.byId(id);
    if (c) c.State = { Running: true };
  }

  async removeContainer(id: string) {
    this.calls.push(`removeContainer ${id}`);
    for (const [name, c] of this.containers) {
      if (c.Id !== id) continue;
      for (const n of this.networks.values()) delete n.Containers![id];
      this.containers.delete(name);
    }
  }
}
