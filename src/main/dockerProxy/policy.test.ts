import { describe, expect, it } from 'vitest';
import {
  MAX_OWNED_CONTAINERS,
  PORTS_WARNING,
  apiPath,
  checkBuildQuery,
  checkContainerCreate,
  checkContainerName,
  checkExecCreate,
  checkNetworkCreate,
  checkPullQuery,
  checkVolumeCreate,
  connectTarget,
  routeRequest,
  scopedFilters,
  scrubInfo,
  tagTarget,
  checkWriteTarget,
  withForcedCapDrop,
  isRunnerImageRef,
  repoOf,
  type Ownership,
  type Resolver
} from './policy';

const WS = '01JWORKSPACEAAAAAAAAAAAAAA';
const ctx = { workspaceId: WS };
const OWN_NET = `fleet-${WS}`;

const owner = (ref: string): Ownership => (ref.startsWith('mine') || ref === OWN_NET ? 'owned' : ref.startsWith('new') ? 'missing' : 'foreign');
const resolver: Resolver = {
  container: async (r) => owner(r),
  network: async (r) => owner(r),
  volume: async (r) => owner(r)
};

const create = (body: Record<string, unknown>) => checkContainerCreate({ Image: 'alpine', ...body }, ctx, resolver);
const host = (hc: Record<string, unknown>) => create({ HostConfig: hc });

describe('routeRequest', () => {
  it.each([
    ['GET', '/_ping', 'ping'],
    ['HEAD', '/v1.47/_ping', 'ping'],
    ['GET', '/v1.47/version', 'version'],
    ['GET', '/info', 'info'],
    ['GET', '/events', 'events'],
    ['POST', '/auth', 'auth'],
    ['GET', '/images/json', 'imageList'],
    ['GET', '/images/ghcr.io/a/b:1/json', 'imageRead'],
    ['GET', '/images/alpine/history', 'imageRead'],
    ['POST', '/images/create', 'imagePull'],
    ['POST', '/build', 'imageBuild'],
    ['POST', '/images/alpine/tag', 'imageTag'],
    ['POST', '/images/ghcr.io/me/app/push', 'imagePush'],
    ['DELETE', '/images/alpine:3', 'imageRemove'],
    ['POST', '/session', 'buildkit'],
    ['POST', '/grpc', 'buildkit'],
    ['GET', '/v1.47/grpc', 'buildkit'],
    ['POST', '/v1.47/containers/create', 'containerCreate'],
    ['GET', '/containers/json', 'containerList'],
    ['POST', '/containers/abc/start', 'container'],
    ['GET', '/containers/abc/logs', 'container'],
    ['PUT', '/containers/abc/archive', 'container'],
    ['DELETE', '/containers/abc', 'container'],
    ['POST', '/containers/abc/exec', 'execCreate'],
    ['POST', '/exec/e1/start', 'exec'],
    ['GET', '/exec/e1/json', 'exec'],
    ['POST', '/networks/create', 'networkCreate'],
    ['GET', '/networks', 'networkList'],
    ['GET', '/networks/n1', 'network'],
    ['POST', '/networks/n1/connect', 'network'],
    ['DELETE', '/networks/n1', 'network'],
    ['POST', '/volumes/create', 'volumeCreate'],
    ['GET', '/volumes', 'volumeList'],
    ['DELETE', '/volumes/v1', 'volume']
  ])('%s %s → %s', (method, path, kind) => {
    expect(routeRequest(method, path).kind).toBe(kind);
  });

  it.each([
    ['POST', '/containers/prune'],
    ['POST', '/containers/abc/update'],
    ['POST', '/containers/abc/pause'],
    ['GET', '/containers/abc/changes'],
    ['GET', '/containers/abc/attach/ws'],
    ['POST', '/images/load'],
    ['GET', '/images/get'],
    ['POST', '/images/prune'],
    ['POST', '/build/prune'],
    ['GET', '/system/df'],
    ['POST', '/swarm/init'],
    ['GET', '/services'],
    ['GET', '/secrets'],
    ['GET', '/plugins'],
    ['POST', '/networks/prune'],
    ['POST', '/volumes/prune'],
    ['PUT', '/volumes/v1'],
    ['POST', '/commit'],
    ['GET', '/distribution/alpine/json']
  ])('denies %s %s', (method, path) => {
    expect(routeRequest(method, path)).toEqual({ kind: 'denied', endpoint: `${method} ${apiPath(path)}` });
  });
});

describe('container create: refused fields', () => {
  it.each<[string, Record<string, unknown>, RegExp]>([
    ['privileged', { Privileged: true }, /HostConfig\.Privileged/],
    ['CapAdd', { CapAdd: ['SYS_ADMIN'] }, /HostConfig\.CapAdd/],
    ['Devices', { Devices: [{ PathOnHost: '/dev/sda' }] }, /HostConfig\.Devices/],
    ['DeviceRequests', { DeviceRequests: [{ Driver: 'nvidia' }] }, /DeviceRequests/],
    ['DeviceCgroupRules', { DeviceCgroupRules: ['c 1:3 mr'] }, /DeviceCgroupRules/],
    ['SecurityOpt seccomp=unconfined', { SecurityOpt: ['seccomp=unconfined'] }, /SecurityOpt seccomp=unconfined/],
    ['SecurityOpt apparmor', { SecurityOpt: ['apparmor=unconfined'] }, /SecurityOpt/],
    ['Sysctls', { Sysctls: { 'net.ipv4.ip_forward': '1' } }, /Sysctls/],
    ['Runtime', { Runtime: 'runc-privileged' }, /Runtime/],
    ['CgroupParent', { CgroupParent: '/' }, /CgroupParent/],
    ['MaskedPaths []', { MaskedPaths: [] }, /MaskedPaths/],
    ['ReadonlyPaths []', { ReadonlyPaths: [] }, /ReadonlyPaths/],
    ['Isolation', { Isolation: 'hyperv' }, /Isolation/],
    ['UsernsMode host', { UsernsMode: 'host' }, /UsernsMode/],
    ['pid host', { PidMode: 'host' }, /PidMode host/],
    ['ipc host', { IpcMode: 'host' }, /IpcMode host/],
    ['uts host', { UTSMode: 'host' }, /UTSMode host/],
    ['cgroupns host', { CgroupnsMode: 'host' }, /CgroupnsMode host/],
    ['pid container:<foreign>', { PidMode: 'container:theirs' }, /must name a container this workspace owns/],
    ['ipc container:<foreign>', { IpcMode: 'container:theirs' }, /must name a container/],
    ['network_mode host', { NetworkMode: 'host' }, /NetworkMode host/],
    ['network_mode bridge', { NetworkMode: 'bridge' }, /NetworkMode bridge/],
    ['network_mode container:<foreign>', { NetworkMode: 'container:theirs' }, /must name a container/],
    ['network_mode foreign network', { NetworkMode: 'theirs-net' }, /must name a network this workspace owns/],
    ['host bind', { Binds: ['/:/host'] }, /bind mount \/:\/host/],
    ['relative bind', { Binds: ['./src:/app'] }, /bind mount/],
    ['bind via Mounts', { Mounts: [{ Type: 'bind', Source: '/etc', Target: '/x' }] }, /Mounts type bind/],
    ['npipe mount', { Mounts: [{ Type: 'npipe', Source: '//./pipe/docker_engine', Target: '/x' }] }, /type npipe/],
    ['volume mount with driver', { Mounts: [{ Type: 'volume', Source: 'mine-v', Target: '/x', VolumeOptions: { DriverConfig: { Name: 'local', Options: { o: 'bind', device: '/' } } } }] }, /DriverConfig/],
    ['volume mount with BindOptions', { Mounts: [{ Type: 'volume', Source: 'mine-v', Target: '/x', BindOptions: { Propagation: 'rshared' } }] }, /Mounts BindOptions/],
    ['foreign volume mount', { Mounts: [{ Type: 'volume', Source: 'theirs-v', Target: '/x' }] }, /belongs to something else/],
    ['foreign volume bind', { Binds: ['theirs-v:/x'] }, /belongs to something else/],
    ['VolumesFrom foreign', { VolumesFrom: ['theirs:ro'] }, /VolumesFrom theirs/],
    ['LogConfig syslog', { LogConfig: { Type: 'syslog', Config: { 'syslog-address': 'udp://10.0.0.1' } } }, /LogConfig\.Type syslog/],
    ['LogConfig fluentd', { LogConfig: { Type: 'fluentd' } }, /LogConfig\.Type fluentd/],
    ['VolumeDriver', { VolumeDriver: 'evil' }, /VolumeDriver/],
    ['Links', { Links: ['theirs:db'] }, /Links/],
    ['StorageOpt', { StorageOpt: { size: '1T' } }, /StorageOpt/],
    ['negative OomScoreAdj', { OomScoreAdj: -1000 }, /OomScoreAdj/],
    ['unknown HostConfig key', { FutureEscape: { anything: true } }, /HostConfig\.FutureEscape is not a field/]
  ])('refuses %s', async (_name, hc, message) => {
    const d = await host(hc);
    expect(d.ok).toBe(false);
    if (!d.ok) {
      expect(d.status).toBe(400);
      expect(d.message).toMatch(/^claude-fleet: /);
      expect(d.message).toMatch(message);
    }
  });

  it('refuses unknown top-level fields, reserved labels and foreign networks in NetworkingConfig', async () => {
    expect((await create({ SomethingNew: 1 })).ok).toBe(false);
    const l = await create({ Labels: { 'com.claude-fleet.id': 'victim' } });
    expect(!l.ok && l.message).toMatch(/label com\.claude-fleet\.id/);
    expect((await create({ Labels: { 'claude-fleet.owner': 'victim' } })).ok).toBe(false);
    const n = await create({ NetworkingConfig: { EndpointsConfig: { 'theirs-net': {} } } });
    expect(!n.ok && n.message).toMatch(/network theirs-net/);
  });

  it("moves the CLI's default endpoint onto the workspace network", async () => {
    const d = await create({
      HostConfig: { NetworkMode: 'default' },
      NetworkingConfig: { EndpointsConfig: { default: { Aliases: ['app'], MacAddress: '' } } }
    });
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect((d.body.NetworkingConfig as { EndpointsConfig: unknown }).EndpointsConfig).toEqual({ [OWN_NET]: { Aliases: ['app'], MacAddress: '' } });
    expect(d.networks).toEqual([OWN_NET]);
    const named = await create({ HostConfig: { NetworkMode: 'mine-net' }, NetworkingConfig: { EndpointsConfig: { default: {} } } });
    expect(!named.ok && named.message).toMatch(/network default/);
  });

  it('refuses a reserved container name', () => {
    expect(checkContainerName('cf-01JVICTIM')?.status).toBe(400);
    expect(checkContainerName('/cf-x')).not.toBeNull();
    expect(checkContainerName('app-1')).toBeNull();
    expect(checkContainerName(null)).toBeNull();
  });
});

describe('container create: allowed and rewritten', () => {
  it('accepts a docker CLI default body, adds the owner label and puts it on the workspace network', async () => {
    const d = await create({
      Labels: { app: 'x' },
      HostConfig: {
        NetworkMode: 'default', CapAdd: null, Devices: [], DeviceRequests: null, MaskedPaths: null, ReadonlyPaths: null,
        SecurityOpt: null, LogConfig: { Type: '', Config: {} }, Isolation: '', Runtime: '', ConsoleSize: [0, 0],
        CgroupnsMode: '', PidMode: '', IpcMode: '', UTSMode: '', UsernsMode: '', Privileged: false, Binds: null, Mounts: null
      }
    });
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.body.Labels).toEqual({ app: 'x', 'claude-fleet.owner': WS });
    expect((d.body.HostConfig as Record<string, unknown>).NetworkMode).toBe(OWN_NET);
    expect(d.networks).toEqual([OWN_NET]);
    expect(d.warnings).toEqual([]);
  });

  it('drops published ports with a warning', async () => {
    const d = await host({ PortBindings: { '80/tcp': [{ HostPort: '8080' }] }, PublishAllPorts: true });
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.warnings).toEqual([PORTS_WARNING]);
    expect(d.body.HostConfig).not.toHaveProperty('PortBindings');
    expect(d.body.HostConfig).not.toHaveProperty('PublishAllPorts');
  });

  it('allows owned networks, containers and volumes, and creates missing named volumes', async () => {
    const d = await create({
      HostConfig: {
        NetworkMode: 'mine-net',
        PidMode: 'container:mine-db',
        VolumesFrom: ['mine-db:ro'],
        Binds: ['mine-v:/data', 'new-v:/cache:rw'],
        Mounts: [{ Type: 'volume', Source: 'new-v2', Target: '/y' }, { Type: 'volume', Target: '/anon' }, { Type: 'tmpfs', Target: '/tmp' }],
        LogConfig: { Type: 'json-file', Config: { 'max-size': '10m' } },
        SecurityOpt: ['no-new-privileges:true'],
        CapDrop: ['ALL']
      },
      NetworkingConfig: { EndpointsConfig: { 'mine-net': { Aliases: ['app'] }, 'mine-other': {} } }
    });
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.networks).toEqual(['mine-net', 'mine-other']);
    expect(d.createVolumes).toEqual(['new-v', 'new-v2']);
  });

  it('drops NET_RAW, merged with the client CapDrop', async () => {
    const capDrop = async (hc: Record<string, unknown>) => {
      const d = await host(hc);
      return d.ok ? (d.body.HostConfig as { CapDrop: unknown }).CapDrop : d.message;
    };
    expect(await capDrop({})).toEqual(['NET_RAW']);
    expect(await capDrop({ CapDrop: null })).toEqual(['NET_RAW']);
    expect(await capDrop({ CapDrop: ['MKNOD', 'SETUID'] })).toEqual(['MKNOD', 'SETUID', 'NET_RAW']);
    expect(await capDrop({ CapDrop: ['cap_net_raw'] })).toEqual(['cap_net_raw']);
    expect(await capDrop({ CapDrop: ['ALL'] })).toEqual(['ALL']);
    expect(await capDrop({ CapDrop: ['all', 'CHOWN'] })).toEqual(['all', 'CHOWN']);
    expect(await capDrop({ CapDrop: 'NET_RAW' })).toMatch(/HostConfig\.CapDrop/);
    expect(await capDrop({ CapDrop: [1] })).toMatch(/HostConfig\.CapDrop/);
    expect(withForcedCapDrop(undefined)).toEqual(['NET_RAW']);
  });

  it('allows network_mode none and container:<owned>', async () => {
    expect((await host({ NetworkMode: 'none' })).ok).toBe(true);
    expect((await host({ NetworkMode: 'container:mine-app' })).ok).toBe(true);
  });

  it('exposes the container cap', () => {
    expect(MAX_OWNED_CONTAINERS).toBe(32);
  });
});

describe('exec create', () => {
  it('refuses privileged exec and unknown fields', () => {
    expect(checkExecCreate({ Cmd: ['sh'], Privileged: true })?.message).toMatch(/Privileged/);
    expect(checkExecCreate({ Cmd: ['sh'], Escape: 'x' })).not.toBeNull();
    expect(checkExecCreate({ Cmd: ['sh'], Tty: true, AttachStdin: true, Privileged: false, User: 'root' })).toBeNull();
  });
});

describe('network create', () => {
  it.each<[string, Record<string, unknown>]>([
    ['macvlan driver', { Name: 'n', Driver: 'macvlan' }],
    ['host driver', { Name: 'n', Driver: 'host' }],
    ['custom IPAM', { Name: 'n', IPAM: { Driver: 'default', Config: [{ Subnet: '10.0.0.0/8' }] } }],
    ['IPAM driver', { Name: 'n', IPAM: { Driver: 'evil' } }],
    ['bridge options', { Name: 'n', Options: { 'com.docker.network.bridge.name': 'docker0' } }],
    ['reserved name', { Name: `fleet-${WS}` }],
    ['other workspace network name', { Name: 'fleet-01JVICTIM' }],
    ['swarm scope', { Name: 'n', Scope: 'swarm' }],
    ['ingress', { Name: 'n', Ingress: true }],
    ['ConfigFrom', { Name: 'n', ConfigFrom: { Network: 'x' } }],
    ['reserved label', { Name: 'n', Labels: { 'claude-fleet.owner': 'victim' } }]
  ])('refuses %s', (_n, body) => {
    expect(checkNetworkCreate(body, ctx).ok).toBe(false);
  });

  it('accepts a compose network and labels it', () => {
    const d = checkNetworkCreate({ Name: 'proj_default', CheckDuplicate: true, Driver: 'bridge', Internal: false, Attachable: false, Labels: { 'com.docker.compose.project': 'proj' }, IPAM: { Driver: 'default', Config: [] }, Options: {} }, ctx);
    expect(d.ok && d.body.Labels).toEqual({ 'com.docker.compose.project': 'proj', 'claude-fleet.owner': WS });
  });

  it('connect needs a container and no driver opts', () => {
    expect(connectTarget({}).ok).toBe(false);
    expect(connectTarget({ Container: 'mine', EndpointConfig: { DriverOpts: { a: 'b' } } }).ok).toBe(false);
    expect(connectTarget({ Container: 'mine', EndpointConfig: { Aliases: ['x'] } })).toEqual({ ok: true, container: 'mine' });
  });
});

describe('volume create', () => {
  it('refuses DriverOpts (o=bind,device=/) and non-local drivers', () => {
    expect(checkVolumeCreate({ Name: 'v', DriverOpts: { type: 'none', o: 'bind', device: '/' } }, ctx).ok).toBe(false);
    expect(checkVolumeCreate({ Name: 'v', Driver: 'rexray' }, ctx).ok).toBe(false);
    expect(checkVolumeCreate({ Name: 'v', ClusterVolumeSpec: { Group: 'x' } }, ctx).ok).toBe(false);
  });

  it('labels a local volume', () => {
    const d = checkVolumeCreate({ Name: 'v', DriverOpts: {} }, ctx);
    expect(d.ok && d.body).toEqual({ Name: 'v', DriverOpts: {}, Driver: 'local', Labels: { 'claude-fleet.owner': WS } });
  });
});

describe('images and build', () => {
  const q = (s: string) => new URLSearchParams(s);
  it('refuses host networking, remote contexts and runner tags on classic builds', () => {
    expect(checkBuildQuery(q('networkmode=host'), ctx).ok).toBe(false);
    expect(checkBuildQuery(q('networkmode=container:abc'), ctx).ok).toBe(false);
    expect(checkBuildQuery(q('remote=http://127.0.0.1:8080/ctx.tar'), ctx).ok).toBe(false);
    expect(checkBuildQuery(q('cgroupparent=/'), ctx).ok).toBe(false);
    const d = checkBuildQuery(q('t=app:1&t=app:latest&version=2&networkmode=default'), ctx);
    expect(d.ok && d.tags).toEqual(['app:1', 'app:latest']);
  });

  it('leaves a build from a container not behind the gateway on the default bridge, flagged', () => {
    const d = checkBuildQuery(q('t=app:1&networkmode=bridge&buildargs=%7B%7D'), ctx);
    expect(d.ok && d.query.toString()).toBe('t=app%3A1&networkmode=bridge&buildargs=%7B%7D');
    expect(d.ok && d.bridge).toBe(true);
    const none = checkBuildQuery(q('networkmode=none'), ctx);
    expect(none.ok && none.bridge).toBe(false);
  });

  describe('behind the gateway', () => {
    const gctx = { workspaceId: WS, gateway: { backNetwork: `back-${WS}` } };
    const URL_ = 'http://cf-gateway:3128';
    const plan = (s: string, peers: string[] = []) => {
      const d = checkBuildQuery(q(s), gctx, peers);
      if (!d.ok) throw new Error(d.message);
      return { ...d, net: d.query.get('networkmode'), args: JSON.parse(d.query.get('buildargs') ?? 'null') };
    };

    it.each(['', 'networkmode=default', 'networkmode=bridge'])('runs RUN steps on back-<id> for %j', (s) => {
      const p = plan(s);
      expect(p.net).toBe(`back-${WS}`);
      expect(p.bridge).toBe(false);
    });

    it('keeps none, and refuses host, container:, the gateway networks and owned networks', () => {
      const p = plan('networkmode=none&buildargs=%7B%22A%22%3A%221%22%7D');
      expect(p.net).toBe('none');
      expect(p.args).toEqual({ A: '1' });
      for (const n of ['host', 'container:abc', `back-${WS}`, `ws-${WS}`, 'fleet-egress', 'mine-net', `fleet-${WS}`]) {
        const d = checkBuildQuery(q(`networkmode=${encodeURIComponent(n)}`), gctx);
        expect(d.ok, n).toBe(false);
        expect(!d.ok && d.message).toBe(`claude-fleet: build networkmode ${n} is not allowed from a workspace`);
      }
    });

    it('adds the gateway proxy as build args in both cases, with peers in NO_PROXY', () => {
      const p = plan('t=app:1', ['db', 'app']);
      expect(p.args).toEqual({
        HTTP_PROXY: URL_, http_proxy: URL_, HTTPS_PROXY: URL_, https_proxy: URL_,
        NO_PROXY: 'localhost,127.0.0.1,cf-gateway,db,app', no_proxy: 'localhost,127.0.0.1,cf-gateway,db,app'
      });
      expect(p.query.getAll('t')).toEqual(['app:1']);
    });

    it("keeps the client's build args and its proxy args, in either case, for both cases", () => {
      const args = { VERSION: '2', https_proxy: 'http://mine:8080', NO_PROXY: 'corp', EMPTY: null };
      const p = plan(`buildargs=${encodeURIComponent(JSON.stringify(args))}`);
      expect(p.args).toEqual({ ...args, HTTP_PROXY: URL_, http_proxy: URL_ });
    });

    it('refuses buildargs that are not a JSON object', () => {
      for (const b of ['not-json', '[1]', '"x"']) {
        expect(checkBuildQuery(q(`buildargs=${encodeURIComponent(b)}`), gctx).ok, b).toBe(false);
      }
      expect(plan('buildargs=null').args.HTTP_PROXY).toBe(URL_);
    });
  });

  it('refuses image import and runner re-tags', () => {
    expect(checkPullQuery(q('fromSrc=http://169.254.169.254/')).ok).toBe(false);
    expect(checkPullQuery(q('fromImage=alpine&tag=3'))).toEqual({ ok: true, ref: 'alpine:3' });
    expect(tagTarget(q('repo=me/app&tag=1'))).toEqual({ ok: true, ref: 'me/app:1' });
  });
});

describe('scoping', () => {
  it('forces the owner label onto list and event filters', () => {
    const out = scopedFilters(new URLSearchParams({ all: '1', filters: JSON.stringify({ label: ['a=b'], status: ['running'] }) }), ctx);
    expect(JSON.parse(out.get('filters')!)).toEqual({ label: ['a=b', `claude-fleet.owner=${WS}`], status: ['running'] });
    expect(JSON.parse(scopedFilters(new URLSearchParams(), ctx).get('filters')!)).toEqual({ label: [`claude-fleet.owner=${WS}`] });
    const mapForm = scopedFilters(new URLSearchParams({ filters: JSON.stringify({ label: { 'x=y': true } }) }), ctx);
    expect(JSON.parse(mapForm.get('filters')!).label).toEqual({ 'x=y': true, [`claude-fleet.owner=${WS}`]: true });
  });

  it('scrubs host paths and swarm fields from info', () => {
    const out = scrubInfo({ DockerRootDir: '/var/lib/docker', Swarm: { NodeID: 'x' }, Name: 'host', OSType: 'linux', ServerVersion: '28' });
    expect(out).toEqual({ OSType: 'linux', ServerVersion: '28' });
  });
});

describe('locally written image names (tag poisoning)', () => {
  const protectedRepos = new Set(['ghcr.io/acme/devbox', 'docker.io/library/node', 'docker.io/me/tooling']);

  it('normalises repositories', () => {
    expect(repoOf('alpine')).toBe('docker.io/library/alpine');
    expect(repoOf('alpine:3.20')).toBe('docker.io/library/alpine');
    expect(repoOf('Me/App:1')).toBe('docker.io/me/app');
    expect(repoOf('index.docker.io/me/app')).toBe('docker.io/me/app');
    expect(repoOf('localhost:5000/app:dev')).toBe('localhost:5000/app');
    expect(repoOf(`ghcr.io/a/b@sha256:${'a'.repeat(64)}`)).toBe('ghcr.io/a/b');
  });

  it.each([
    ['the runner image', 'ghcr.io/imioimi/claude-fleet/runner:latest', /runner image/],
    ['a runner image not pulled yet', 'ghcr.io/imioimi/claude-fleet/runner-devops:latest', /runner image/],
    ['any */claude-fleet/* repository', 'registry.example.com/team/claude-fleet/custom:1', /runner image/],
    ['another tag of a manifest image', 'ghcr.io/acme/devbox:poisoned', /a workspace runs from/],
    ['a Docker Hub short name of a library image', 'node:22', /a workspace runs from/],
    ['an image-library repository', 'me/tooling:latest', /a workspace runs from/]
  ])('refuses %s', (_n, ref, message) => {
    const r = checkWriteTarget(ref, protectedRepos);
    expect(r?.status).toBe(400);
    expect(r?.message).toMatch(message);
  });

  it('allows an unrelated name', () => {
    expect(checkWriteTarget('app:1', protectedRepos)).toBeNull();
    expect(checkWriteTarget('ghcr.io/acme/devbox-app:1', protectedRepos)).toBeNull();
    expect(isRunnerImageRef('docker.io/library/alpine')).toBe(false);
  });
});

describe('behind the network gateway (D248, D256)', () => {
  const BACK = `back-${WS}`;
  const gctx = { workspaceId: WS, gateway: { backNetwork: BACK } };
  const gcreate = (body: Record<string, unknown>) => checkContainerCreate({ Image: 'alpine', ...body }, gctx, resolver);

  it('defaults NetworkMode to back-<id> and moves the CLI default endpoint there', async () => {
    const d = await gcreate({ HostConfig: { NetworkMode: 'default' }, NetworkingConfig: { EndpointsConfig: { default: { Aliases: ['x'] } } } });
    if (!d.ok) throw new Error(d.message);
    expect((d.body.HostConfig as { NetworkMode: string }).NetworkMode).toBe(BACK);
    expect((d.body.NetworkingConfig as { EndpointsConfig: unknown }).EndpointsConfig).toEqual({ [BACK]: { Aliases: ['x'] } });
    expect(d.networks).toEqual([BACK]);
    expect(d.joinBack).toBe(false);
  });

  it('allows back-<id> by name and joins back-<id> after create from an owned network', async () => {
    const own = await gcreate({ HostConfig: { NetworkMode: BACK } });
    expect(own.ok && own.joinBack).toBe(false);
    const compose = await gcreate({ HostConfig: { NetworkMode: 'mine-net' }, NetworkingConfig: { EndpointsConfig: { 'mine-net': { Aliases: ['app'] } } } });
    if (!compose.ok) throw new Error(compose.message);
    expect(compose.networks).toEqual(['mine-net']);
    expect(compose.joinBack).toBe(true);
    const none = await gcreate({ HostConfig: { NetworkMode: 'none' } });
    expect(none.ok && none.joinBack).toBe(false);
    const shared = await gcreate({ HostConfig: { NetworkMode: 'container:mine1' } });
    expect(shared.ok && shared.joinBack).toBe(false);
  });

  it('keeps fleet-<id> as the default for a workspace not yet behind the gateway', async () => {
    const d = await create({});
    expect(d.ok && (d.body.HostConfig as { NetworkMode: string }).NetworkMode).toBe(OWN_NET);
    expect(d.ok && d.joinBack).toBe(false);
  });

  it.each([
    [`ws-${WS}`],
    ['ws-01KOTHER'],
    ['fleet-egress'],
    ['back-01KOTHER']
  ])('refuses joining gateway network %s', async (net) => {
    for (const c of [gctx, ctx]) {
      const mode = await checkContainerCreate({ Image: 'alpine', HostConfig: { NetworkMode: net } }, c, resolver);
      expect(mode).toEqual({ ok: false, status: 403, message: `claude-fleet: ${net} is a gateway network; nothing can join it from a workspace` });
      const ep = await checkContainerCreate({ Image: 'alpine', NetworkingConfig: { EndpointsConfig: { [net]: {} } } }, c, resolver);
      expect(ep.ok).toBe(false);
    }
  });

  it('refuses NetworkMode container:cf-gateway and container:<workspace container>', async () => {
    const gw = await gcreate({ HostConfig: { NetworkMode: 'container:cf-gateway' } });
    expect(gw).toEqual({
      ok: false,
      status: 400,
      message: "claude-fleet: HostConfig.NetworkMode container:cf-gateway is not allowed: cf-gateway is the network gateway; a workspace can't use it"
    });
    const self = await gcreate({ HostConfig: { NetworkMode: `container:cf-${WS}` } });
    expect(self.ok).toBe(false);
    expect(!self.ok && self.message).toMatch(/this workspace's own container/);
    const pid = await gcreate({ HostConfig: { PidMode: 'container:cf-gateway' } });
    expect(!pid.ok && pid.message).toMatch(/network gateway/);
  });

  it('refuses reserved aliases and hostnames', async () => {
    for (const alias of ['cf-gateway', `cf-${WS}`, 'CF-Gateway', 'localhost']) {
      const d = await gcreate({ HostConfig: { NetworkMode: 'mine-net' }, NetworkingConfig: { EndpointsConfig: { 'mine-net': { Aliases: [alias] } } } });
      expect(d).toEqual({ ok: false, status: 400, message: `claude-fleet: network alias ${alias} is reserved for claude-fleet` });
    }
    expect((await gcreate({ Hostname: 'cf-gateway' })).ok).toBe(false);
    expect(connectTarget({ Container: 'mine1', EndpointConfig: { Aliases: ['cf-gateway'] } })).toEqual({
      ok: false,
      status: 400,
      message: 'claude-fleet: network alias cf-gateway is reserved for claude-fleet'
    });
    expect(connectTarget({ Container: 'mine1', EndpointConfig: { Aliases: ['app'] } }).ok).toBe(true);
  });

  it('refuses gateway network names and role labels, and forces compose networks internal', () => {
    for (const Name of [`ws-${WS}`, 'back-x', 'fleet-egress']) {
      expect(checkNetworkCreate({ Name }, gctx)).toEqual({ ok: false, status: 400, message: `claude-fleet: network name ${Name} is reserved` });
    }
    expect(checkNetworkCreate({ Name: 'p_default', Labels: { 'claude-fleet.role': 'ws' } }, gctx).ok).toBe(false);
    const d = checkNetworkCreate({ Name: 'p_default', Internal: false }, gctx);
    expect(d.ok && d.body.Internal).toBe(true);
    const old = checkNetworkCreate({ Name: 'p_default' }, ctx);
    expect(old.ok && old.body.Internal).toBeUndefined();
  });
});
