// One workspace's Docker API endpoint: an HTTP/1.1 server that applies
// policy.ts and forwards what it allows to the host daemon (a Unix socket, or a named pipe on Windows).

import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { OWNER_LABEL, createWithFleetSubnet, isPoolOverlap, workspaceNetworkName, type NetworkSummary } from '../workspaceNetwork.js';
import { GATEWAY_CONTAINER, NETWORK_OF_LABEL, ROLE_LABEL, backNetworkName, wsNetworkName } from '../gateway/constants.js';
import { withLaunchedProxyEnv } from '../gateway/containerEnv.js';
import { containerNames, type OwnedContainerInfo } from '../gateway/services.js';
import { builtImageIds, type ImageStore } from './images.js';
import {
  BUILDKIT_REFUSED,
  MAX_OWNED_CONTAINERS,
  checkWriteTarget,
  checkBuildQuery,
  checkContainerCreate,
  checkContainerName,
  checkExecCreate,
  checkNetworkCreate,
  checkPullQuery,
  checkVolumeCreate,
  connectTarget,
  deniedEndpoint,
  gatewayNetworkRefusal,
  protectedContainer,
  isRunnerImageRef,
  ownerOf,
  refuse,
  routeRequest,
  scopedFilters,
  scrubInfo,
  tagTarget,
  type Ownership,
  type CreatePlan,
  type PolicyCtx,
  type Refusal,
  type Resolver,
  type Route
} from './policy.js';

const MAX_JSON_BODY = 8 * 1024 * 1024;

export interface DockerProxyOpts {
  workspaceId: string;
  /** Host daemon socket. */
  upstreamSocket: string;
  images: ImageStore;
  /** Name of the workspace's own container, connected to owned networks its containers join. */
  workspaceContainer: string;
  /** `repoOf` values a workspace runs from (manifest images, image library); never locally writable. */
  protectedRepos?: () => Promise<ReadonlySet<string>>;
  /** Whether another workspace's proxy built or pulled this image id. */
  ownedElsewhere?: (imageId: string) => Promise<boolean>;
  /** The network gateway, for a workspace container on `ws-<id>` (D248, D256). */
  gateway?: ProxyGateway;
  onError?: (message: string) => void;
}

export interface ProxyGateway {
  /** Ensures `back-<id>` exists with the gateway on it; returns its name. */
  backNetwork(): Promise<string>;
  /** A launched container started, stopped, was removed, renamed or changed networks. */
  containersChanged(): void;
}

interface UpstreamReply {
  status: number;
  body: Buffer;
}

interface Looked {
  o: Ownership;
  id?: string;
  name?: string;
  labels?: Record<string, string>;
  internal?: boolean;
}

/** Container actions that change which services run or what they're called. */
const SERVICE_ACTIONS = new Set(['start', 'stop', 'restart', 'kill', 'remove', 'rename']);

type ObjectKind = 'container' | 'network' | 'volume';

/** `url` with its first `/<kind>s/<ref>` segment replaced by the resolved id. */
export function pinObject(url: URL, kind: ObjectKind, id: string): string {
  return url.pathname.replace(new RegExp(`/${kind}s/[^/]+`), `/${kind}s/${encodeURIComponent(id)}`) + url.search;
}

/** `ref` without its tag or digest, as the client wrote it. */
function repoName(ref: string): string {
  let r = ref.trim();
  const at = r.indexOf('@');
  if (at >= 0) r = r.slice(0, at);
  const colon = r.lastIndexOf(':');
  return colon > r.lastIndexOf('/') ? r.slice(0, colon) : r;
}

class Refused extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.message);
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': buf.length });
  res.end(buf);
}

function sendRefusal(res: http.ServerResponse, r: Refusal): void {
  sendJson(res, r.status, { message: r.message });
}

function readBody(req: http.IncomingMessage, limit = MAX_JSON_BODY): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Refused(refuse(413, 'request body too large')));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJson(buf: Buffer): unknown {
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Refused(refuse(400, 'request body is not valid JSON'));
  }
}

function pathWithQuery(pathname: string, q: URLSearchParams): string {
  const s = q.toString();
  return s ? `${pathname}?${s}` : pathname;
}

function forwardHeaders(req: http.IncomingMessage, bodyLength?: number): http.OutgoingHttpHeaders {
  const h: http.OutgoingHttpHeaders = { ...req.headers, host: 'docker' };
  if (bodyLength !== undefined) {
    delete h['transfer-encoding'];
    h['content-length'] = bodyLength;
    h['content-type'] = 'application/json';
  }
  return h;
}

export class DockerProxy {
  private readonly server: http.Server;
  private closed = false;
  private readonly ctx: PolicyCtx;
  readonly resolver: Resolver;

  constructor(private readonly opts: DockerProxyOpts) {
    this.ctx = { workspaceId: opts.workspaceId };
    this.resolver = {
      container: async (ref) => (await this.lookup('container', ref)).o,
      network: async (ref) => (await this.lookup('network', ref)).o,
      volume: async (ref) => (await this.lookup('volume', ref)).o
    };
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    this.server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.handleUpgrade(req, socket, head);
    });
    this.server.on('clientError', (_e, socket) => socket.destroy());
  }

  listen(path: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(path, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
  }

  /** Serves a connection accepted elsewhere (the Windows mTLS listener, D239). */
  attach(socket: Duplex): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    this.server.emit('connection', socket);
  }

  close(): void {
    this.closed = true;
    this.server.close();
    this.server.closeAllConnections?.();
  }

  // ── upstream ───────────────────────────────────────────────────────────

  private upstream(method: string, path: string, body?: unknown): Promise<UpstreamReply> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = http.request(
        {
          socketPath: this.opts.upstreamSocket,
          method,
          path,
          headers: { host: 'docker', ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}) }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 502, body: Buffer.concat(chunks) }));
          res.on('error', reject);
        }
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  private async upstreamJson(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const r = await this.upstream(method, path, body);
    let json: unknown = null;
    try {
      json = r.body.length ? JSON.parse(r.body.toString('utf8')) : null;
    } catch {
      /* non-JSON daemon reply */
    }
    return { status: r.status, json };
  }

  private async lookup(kind: ObjectKind, ref: string): Promise<Looked> {
    const path = kind === 'container' ? `/containers/${encodeURIComponent(ref)}/json` : `/${kind}s/${encodeURIComponent(ref)}`;
    const r = await this.upstreamJson('GET', path);
    if (r.status === 404) return { o: 'missing' };
    if (r.status !== 200) throw new Error(`daemon answered ${r.status} for ${path}`);
    const j = r.json as { Id?: string; Name?: string; Internal?: boolean; Labels?: Record<string, string> | null; Config?: { Labels?: Record<string, string> | null } } | null;
    const id = kind === 'volume' ? j?.Name : j?.Id;
    const labels = (kind === 'container' ? j?.Config?.Labels : j?.Labels) ?? {};
    return {
      o: ownerOf(r.json) === this.opts.workspaceId && id ? 'owned' : 'foreign',
      id,
      name: j?.Name?.replace(/^\//, ''),
      labels,
      internal: j?.Internal === true
    };
  }

  /** The object's immutable id, so the forwarded call can't land on a same-named replacement. */
  private async requireOwned(kind: ObjectKind, ref: string): Promise<string> {
    if (kind === 'container') {
      const p = protectedContainer(ref, this.ctx);
      if (p) throw new Refused(p);
    }
    const { o, id, name, labels } = await this.lookup(kind, ref);
    if (o === 'missing') throw new Refused({ ok: false, status: 404, message: `No such ${kind}: ${ref}` });
    if (kind === 'container' && o === 'foreign') {
      const p = labels?.[ROLE_LABEL] === 'gateway' ? protectedContainer(GATEWAY_CONTAINER, this.ctx) : name ? protectedContainer(name, this.ctx) : null;
      if (p) throw new Refused(p);
    }
    if (o === 'foreign' || !id) throw new Refused(refuse(403, `${kind} ${ref} does not belong to this workspace`));
    return id;
  }

  /** The workspace container is on `ws-<id>`: launched containers go behind the gateway (D248). */
  private async policyCtx(): Promise<PolicyCtx> {
    if (!this.opts.gateway) return this.ctx;
    const r = await this.upstreamJson('GET', `/containers/${encodeURIComponent(this.opts.workspaceContainer)}/json`);
    const nets = (r.json as { NetworkSettings?: { Networks?: Record<string, unknown> | null } } | null)?.NetworkSettings?.Networks;
    if (r.status !== 200 || !nets || !(wsNetworkName(this.opts.workspaceId) in nets)) return this.ctx;
    return { ...this.ctx, gateway: { backNetwork: backNetworkName(this.opts.workspaceId) } };
  }

  /**
   * A network the workspace may address: an owned one, or (behind the gateway) its own `back-<id>`,
   * which carries `network-of` instead of the owner label. Gateway networks are refused by name and by label.
   */
  private async requireNetwork(ref: string, ctx: PolicyCtx): Promise<{ id: string; ownBack: boolean; internal: boolean }> {
    const g = gatewayNetworkRefusal(ref, ctx);
    if (g) throw new Refused(g);
    const l = await this.lookup('network', ref);
    if (l.o === 'missing') throw new Refused({ ok: false, status: 404, message: `No such network: ${ref}` });
    const role = l.labels?.[ROLE_LABEL];
    if (role) {
      if (ctx.gateway && role === 'back' && l.labels?.[NETWORK_OF_LABEL] === this.opts.workspaceId && l.id) {
        return { id: l.id, ownBack: true, internal: l.internal === true };
      }
      throw new Refused(refuse(403, `${l.name ?? ref} is a gateway network; nothing can join it from a workspace`));
    }
    if (l.o !== 'owned' || !l.id) throw new Refused(refuse(403, `network ${ref} does not belong to this workspace`));
    return { id: l.id, ownBack: false, internal: l.internal === true };
  }

  private static notInternal(name: string): Refusal {
    return refuse(400, `network ${name} is not internal; remove it so it's created again behind the network gateway`);
  }

  /** Names of every container the workspace launched, for a new container's `NO_PROXY`. */
  private async ownedPeerNames(): Promise<string[]> {
    const q = scopedFilters(new URLSearchParams({ all: '1' }), this.ctx);
    const r = await this.upstreamJson('GET', pathWithQuery('/containers/json', q));
    const out = new Set<string>();
    for (const c of Array.isArray(r.json) ? (r.json as { Id?: string }[]) : []) {
      if (!c.Id) continue;
      const i = await this.upstreamJson('GET', `/containers/${encodeURIComponent(c.Id)}/json`);
      if (i.status === 200 && i.json) for (const n of containerNames(i.json as OwnedContainerInfo)) out.add(n);
    }
    return [...out];
  }

  private async imageId(ref: string): Promise<{ id: string; tags: string[] } | null> {
    const r = await this.upstreamJson('GET', `/images/${encodeURIComponent(ref)}/json`);
    if (r.status === 404) return null;
    if (r.status !== 200) throw new Error(`daemon answered ${r.status} for image ${ref}`);
    const j = r.json as { Id?: string; RepoTags?: string[] } | null;
    return j?.Id ? { id: j.Id, tags: j.RepoTags ?? [] } : null;
  }

  /**
   * A locally written name (build `t`, tag): not a protected repository, not a repository holding
   * another workspace's images, and the exact tag free or already this workspace's.
   */
  private async requireTagAvailable(ref: string): Promise<void> {
    const bad = checkWriteTarget(ref, (await this.opts.protectedRepos?.()) ?? new Set());
    if (bad) throw new Refused(bad);
    const filters = JSON.stringify({ reference: [repoName(ref)] });
    const same = await this.upstreamJson('GET', `/images/json?filters=${encodeURIComponent(filters)}`);
    for (const img of Array.isArray(same.json) ? (same.json as { Id?: string }[]) : []) {
      if (!img.Id || (await this.opts.images.has(img.Id))) continue;
      if (await this.opts.ownedElsewhere?.(img.Id)) throw new Refused(refuse(403, `${ref} is a repository another workspace writes to`));
    }
    const cur = await this.imageId(ref);
    if (cur && !(await this.opts.images.has(cur.id))) {
      throw new Refused(refuse(403, `${ref} names an image this workspace didn't build or pull`));
    }
  }

  private async ownedContainerCount(): Promise<number> {
    const q = scopedFilters(new URLSearchParams({ all: '1' }), this.ctx);
    const r = await this.upstreamJson('GET', pathWithQuery('/containers/json', q));
    return Array.isArray(r.json) ? r.json.length : 0;
  }

  private changed(ctx: PolicyCtx): void {
    if (ctx.gateway) this.opts.gateway?.containersChanged();
  }

  private async connectWorkspace(network: string): Promise<void> {
    const r = await this.upstream('POST', `/networks/${encodeURIComponent(network)}/connect`, { Container: this.opts.workspaceContainer });
    // 403: already connected.
    if (r.status >= 300 && r.status !== 403) {
      this.opts.onError?.(`connecting ${this.opts.workspaceContainer} to ${network} failed: ${r.status} ${r.body.toString('utf8').slice(0, 200)}`);
    }
  }

  // ── forwarding ─────────────────────────────────────────────────────────

  private forward(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string,
    o: {
      body?: Buffer;
      transform?: (status: number, body: Buffer) => Buffer;
      headers?: (h: http.IncomingHttpHeaders) => http.IncomingHttpHeaders;
      tap?: (chunk: Buffer) => Promise<unknown>[];
      done?: (status: number) => void;
    } = {}
  ): void {
    const up = http.request(
      { socketPath: this.opts.upstreamSocket, method: req.method, path, headers: forwardHeaders(req, o.body?.length) },
      (upRes) => {
        const status = upRes.statusCode ?? 502;
        if (o.transform) {
          const chunks: Buffer[] = [];
          upRes.on('data', (c: Buffer) => chunks.push(c));
          upRes.on('end', () => {
            const raw = Buffer.concat(chunks);
            let out: Buffer = raw;
            try {
              out = o.transform!(status, raw);
            } catch {
              /* unparseable daemon reply passes through unchanged */
            }
            const headers = { ...upRes.headers, 'content-length': String(out.length) };
            delete headers['transfer-encoding'];
            res.writeHead(status, headers);
            res.end(out);
            o.done?.(status);
          });
          return;
        }
        res.writeHead(status, o.headers ? o.headers(upRes.headers) : upRes.headers);
        // Streaming replies (wait, events, logs -f) can hold their body indefinitely, and the
        // client blocks on these headers: docker run waits for /wait's before it starts the container.
        res.flushHeaders();
        if (o.tap) {
          // The response ends only after tap's work settles, so a client never sees its build before it's recorded.
          const pending: Promise<unknown>[] = [];
          upRes.on('data', (c: Buffer) => {
            pending.push(...o.tap!(c));
            if (!res.write(c)) {
              upRes.pause();
              res.once('drain', () => upRes.resume());
            }
          });
          upRes.on('end', () => {
            void Promise.allSettled(pending).then(() => {
              res.end();
              o.done?.(status);
            });
          });
          return;
        }
        upRes.on('end', () => o.done?.(status));
        upRes.pipe(res);
      }
    );
    up.on('error', (e) => {
      if (!res.headersSent) sendJson(res, 502, { message: `claude-fleet: Docker daemon unreachable (${e.message})` });
      else res.destroy();
    });
    res.on('close', () => {
      if (!res.writableFinished) up.destroy();
    });
    if (o.body) up.end(o.body);
    else req.pipe(up);
  }

  // ── requests ───────────────────────────────────────────────────────────

  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://docker');
      await this.dispatch(routeRequest(req.method ?? 'GET', url.pathname), req, res, url);
    } catch (e) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof Refused) sendRefusal(res, e.refusal);
      else {
        this.opts.onError?.(String(e));
        sendJson(res, 500, { message: `claude-fleet: ${e instanceof Error ? e.message : String(e)}` });
      }
    }
  }

  private async dispatch(route: Route, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const { pathname, searchParams: q } = url;
    const fwd = (path = req.url ?? pathname) => this.forward(req, res, path);
    const json = async () => parseJson(await readBody(req));
    const ensure = <T extends object>(d: ({ ok: true } & T) | Refusal): T => {
      if (!d.ok) throw new Refused(d);
      return d;
    };

    switch (route.kind) {
      case 'denied':
        throw new Refused(deniedEndpoint(route.endpoint));
      case 'buildkit':
        throw new Refused(refuse(403, BUILDKIT_REFUSED));
      case 'ping':
        // Builder-Version 1 makes a CLI without DOCKER_BUILDKIT default to the classic builder.
        return this.forward(req, res, req.url ?? pathname, { headers: (h) => ({ ...h, 'builder-version': '1' }) });
      case 'version':
      case 'auth':
      case 'imageList':
      case 'imageRead':
        return fwd();
      case 'info':
        return this.forward(req, res, req.url ?? pathname, {
          transform: (status, body) => (status === 200 ? Buffer.from(JSON.stringify(scrubInfo(JSON.parse(body.toString('utf8'))))) : body)
        });
      case 'events':
      case 'containerList':
      case 'networkList':
      case 'volumeList':
        return fwd(pathWithQuery(pathname, scopedFilters(q, this.ctx)));

      case 'imagePull': {
        const { ref } = ensure(checkPullQuery(q));
        return this.forward(req, res, req.url ?? pathname, {
          done: (status) => {
            if (status !== 200) return;
            void this.imageId(ref)
              .then((img) => img && this.opts.images.add(img.id, 'pull'))
              .catch((e) => this.opts.onError?.(`recording pulled ${ref}: ${String(e)}`));
          }
        });
      }
      case 'imageBuild': {
        const ctx = await this.policyCtx();
        const plan = ensure(checkBuildQuery(q, ctx, ctx.gateway ? await this.ownedPeerNames() : []));
        for (const t of plan.tags) await this.requireTagAvailable(t);
        if (ctx.gateway && plan.query.get('networkmode') === ctx.gateway.backNetwork) await this.requireBackNetwork();
        if (plan.bridge) {
          this.opts.onError?.(`build RUN steps use Docker's default bridge: ${this.opts.workspaceContainer} isn't behind the network gateway until it is recreated`);
        }
        let tail = '';
        return this.forward(req, res, pathWithQuery(pathname, plan.query), {
          tap: (chunk) => {
            const text = tail + chunk.toString('utf8');
            tail = text.slice(-256);
            return builtImageIds(text).map((id) =>
              this.opts.images.add(id, 'build').catch((e) => this.opts.onError?.(`recording built ${id}: ${String(e)}`)));
          }
        });
      }
      case 'imageTag': {
        const { ref } = ensure(tagTarget(q));
        await this.requireTagAvailable(ref);
        return fwd();
      }
      case 'imagePush': {
        const img = await this.imageId(route.name);
        if (!img || !(await this.opts.images.has(img.id))) {
          throw new Refused(refuse(403, `can push only images this workspace built or pulled`));
        }
        return fwd();
      }
      case 'imageRemove': {
        if (q.get('force') === '1' || q.get('force') === 'true') throw new Refused(refuse(400, 'force-removing images is not allowed'));
        if (isRunnerImageRef(route.name)) throw new Refused(refuse(403, `${route.name} is a claude-fleet runner image`));
        const img = await this.imageId(route.name);
        if (!img) throw new Refused({ ok: false, status: 404, message: `No such image: ${route.name}` });
        if (img.tags.some(isRunnerImageRef)) throw new Refused(refuse(403, `${route.name} is a claude-fleet runner image`));
        if (!(await this.opts.images.has(img.id))) throw new Refused(refuse(403, `${route.name} wasn't built or pulled by this workspace`));
        return this.forward(req, res, req.url ?? pathname, {
          done: (status) => {
            if (status !== 200) return;
            void this.imageId(img.id).then((left) => (left ? undefined : this.opts.images.remove(img.id)));
          }
        });
      }

      case 'containerCreate': {
        const named = checkContainerName(q.get('name'));
        if (named) throw new Refused(named);
        if ((await this.ownedContainerCount()) >= MAX_OWNED_CONTAINERS) {
          throw new Refused(refuse(409, `a workspace may own at most ${MAX_OWNED_CONTAINERS} containers; remove some first`));
        }
        const ctx = await this.policyCtx();
        const plan = ensure(await checkContainerCreate(await json(), ctx, this.resolver));
        if (ctx.gateway) await this.prepareBehindGateway(plan, ctx.gateway.backNetwork, q.get('name'));
        for (const v of plan.createVolumes) {
          const r = await this.upstream('POST', '/volumes/create', { Name: v, Driver: 'local', Labels: { [OWNER_LABEL]: this.opts.workspaceId } });
          if (r.status >= 300) throw new Refused(refuse(r.status, `creating volume ${v} failed`));
        }
        if (!ctx.gateway) {
          return this.forward(req, res, req.url ?? pathname, {
            body: Buffer.from(JSON.stringify(plan.body)),
            transform: (status, out) => {
              if (status !== 201) return out;
              const created = JSON.parse(out.toString('utf8')) as { Id?: string; Warnings?: string[] | null };
              created.Warnings = [...(created.Warnings ?? []), ...plan.warnings];
              return Buffer.from(JSON.stringify(created));
            },
            done: (status) => {
              if (status !== 201) return;
              const own = workspaceNetworkName(this.opts.workspaceId);
              for (const n of plan.networks) if (n !== own) void this.connectWorkspace(n);
            }
          });
        }
        // Behind the gateway the reply waits for the `back-<id>` connect, so the client's start sees it.
        const up = await this.upstream('POST', req.url ?? pathname, plan.body);
        let out = up.body;
        if (up.status === 201) {
          const created = JSON.parse(up.body.toString('utf8')) as { Id?: string; Warnings?: string[] | null };
          const warnings = [...plan.warnings];
          if (plan.joinBack && created.Id) {
            const c = await this.upstream('POST', `/networks/${encodeURIComponent(ctx.gateway.backNetwork)}/connect`, { Container: created.Id });
            if (c.status >= 300 && c.status !== 403) {
              this.opts.onError?.(`connecting ${created.Id} to ${ctx.gateway.backNetwork} failed: ${c.status} ${c.body.toString('utf8').slice(0, 200)}`);
              warnings.push(`claude-fleet couldn't connect this container to ${ctx.gateway.backNetwork}; it has no route to the network gateway`);
            }
          }
          created.Warnings = [...(created.Warnings ?? []), ...warnings];
          out = Buffer.from(JSON.stringify(created));
        }
        res.writeHead(up.status, { 'Content-Type': 'application/json', 'Content-Length': out.length });
        res.end(out);
        return;
      }
      case 'container': {
        const id = await this.requireOwned('container', route.id);
        if (route.action === 'rename') {
          const named = checkContainerName(q.get('name'));
          if (named) throw new Refused(named);
        }
        if (!SERVICE_ACTIONS.has(route.action) || !this.opts.gateway) return fwd(pinObject(url, 'container', id));
        const ctx = await this.policyCtx();
        if (ctx.gateway && (route.action === 'start' || route.action === 'restart')) await this.requireInternalNetworks(id, ctx.gateway.backNetwork);
        return this.forward(req, res, pinObject(url, 'container', id), {
          done: (status) => {
            if (status < 300 || status === 304) this.changed(ctx);
          }
        });
      }
      case 'execCreate': {
        const id = await this.requireOwned('container', route.id);
        const body = await json();
        const bad = checkExecCreate(body);
        if (bad) throw new Refused(bad);
        return this.forward(req, res, pinObject(url, 'container', id), { body: Buffer.from(JSON.stringify(body)) });
      }
      case 'exec': {
        await this.requireOwnedExec(route.id);
        return fwd();
      }

      case 'networkCreate': {
        const { body } = ensure(checkNetworkCreate(await json(), await this.policyCtx()));
        const reply = await createWithFleetSubnet(
          async () => {
            const r = await this.upstreamJson('GET', '/networks');
            return Array.isArray(r.json) ? (r.json as NetworkSummary[]) : [];
          },
          async (subnet) => {
            const r = await this.upstream('POST', pathname, {
              ...body,
              ...(subnet ? { IPAM: { Driver: 'default', Config: [{ Subnet: subnet }] } } : {})
            });
            if (r.status >= 400) {
              let parsed: unknown = null;
              try {
                parsed = JSON.parse(r.body.toString('utf8'));
              } catch {
                /* non-JSON */
              }
              const err = { statusCode: r.status, json: parsed, reply: r };
              if (isPoolOverlap(err)) throw err;
            }
            return r;
          }
        ).catch((e: { reply?: UpstreamReply }) => {
          if (e?.reply) return e.reply;
          throw e;
        });
        res.writeHead(reply.status, { 'Content-Type': 'application/json', 'Content-Length': reply.body.length });
        res.end(reply.body);
        return;
      }
      case 'network': {
        const ctx = await this.policyCtx();
        const { id, ownBack, internal } = await this.requireNetwork(route.id, ctx);
        const path = pinObject(url, 'network', id);
        if (route.action === 'remove' && (ownBack || (await this.isOwnNetwork(id)))) {
          throw new Refused(refuse(403, `${route.id} is the workspace's own network`));
        }
        if (route.action === 'connect' || route.action === 'disconnect') {
          const body = await json();
          const { container } = ensure(connectTarget(body));
          const containerId = await this.requireOwned('container', container);
          if (ctx.gateway && route.action === 'connect' && !ownBack && !internal) throw new Refused(DockerProxy.notInternal(route.id));
          return this.forward(req, res, path, {
            body: Buffer.from(JSON.stringify({ ...(body as object), Container: containerId })),
            done: (status) => {
              if (status !== 200) return;
              if (ctx.gateway) this.changed(ctx);
              else if (route.action === 'connect') void this.connectWorkspace(id);
            }
          });
        }
        return fwd(path);
      }

      case 'volumeCreate': {
        const { body } = ensure(checkVolumeCreate(await json(), this.ctx));
        return this.forward(req, res, req.url ?? pathname, { body: Buffer.from(JSON.stringify(body)) });
      }
      case 'volume':
        return fwd(pinObject(url, 'volume', await this.requireOwned('volume', route.name)));
    }
  }

  /**
   * Behind the gateway: every network but `back-<id>` must be internal, `back-<id>` must exist with the
   * gateway on it, and the container gets the gateway proxy env with its peers' names in `NO_PROXY`.
   */
  private async prepareBehindGateway(plan: CreatePlan, back: string, name: string | null): Promise<void> {
    for (const n of plan.networks) {
      if (n === back) continue;
      const l = await this.lookup('network', n);
      if (!l.internal) throw new Refused(DockerProxy.notInternal(n));
    }
    await this.requireBackNetwork();
    const body = plan.body as { Env?: string[] | null; NetworkingConfig?: { EndpointsConfig?: Record<string, { Aliases?: string[] | null }> | null } };
    const own = new Set<string>();
    if (name) own.add(name.replace(/^\//, '').toLowerCase());
    for (const ep of Object.values(body.NetworkingConfig?.EndpointsConfig ?? {})) for (const a of ep?.Aliases ?? []) own.add(a.toLowerCase());
    body.Env = withLaunchedProxyEnv(body.Env, [...(await this.ownedPeerNames()), ...own]);
  }

  /** A container launched before the recreate can still be on a network with a route out (`fleet-<id>`). */
  private async requireInternalNetworks(containerId: string, back: string): Promise<void> {
    const r = await this.upstreamJson('GET', `/containers/${encodeURIComponent(containerId)}/json`);
    const nets = (r.json as { NetworkSettings?: { Networks?: Record<string, unknown> | null } } | null)?.NetworkSettings?.Networks ?? {};
    for (const n of Object.keys(nets)) {
      if (n === back || n === 'none') continue;
      const l = await this.lookup('network', n);
      if (l.o !== 'missing' && !l.internal) {
        throw new Refused(refuse(400, `container ${containerId.slice(0, 12)} is on network ${n}, which is not internal; remove it and create it again behind the network gateway`));
      }
    }
  }

  /** `back-<id>` exists with the gateway on it, else 503. */
  private async requireBackNetwork(): Promise<void> {
    if (!this.opts.gateway) throw new Refused(refuse(503, 'the network gateway is not available'));
    try {
      await this.opts.gateway.backNetwork();
    } catch (e) {
      throw new Refused(refuse(503, `the network gateway is not available: ${e instanceof Error ? e.message : String(e)}`));
    }
  }

  private async isOwnNetwork(id: string): Promise<boolean> {
    const own = await this.lookup('network', workspaceNetworkName(this.opts.workspaceId));
    return own.id === id;
  }

  private async requireOwnedExec(execId: string): Promise<void> {
    const r = await this.upstreamJson('GET', `/exec/${encodeURIComponent(execId)}/json`);
    if (r.status === 404) throw new Refused({ ok: false, status: 404, message: `No such exec instance: ${execId}` });
    const containerId = (r.json as { ContainerID?: string } | null)?.ContainerID;
    if (r.status !== 200 || !containerId) throw new Error(`daemon answered ${r.status} for exec ${execId}`);
    await this.requireOwned('container', containerId);
  }

  // ── hijacked connections ───────────────────────────────────────────────

  async handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => socket.destroy());
    let target = req.url ?? '/';
    try {
      const url = new URL(req.url ?? '/', 'http://docker');
      const route = routeRequest(req.method ?? 'GET', url.pathname);
      if (route.kind === 'container' && route.action === 'attach') target = pinObject(url, 'container', await this.requireOwned('container', route.id));
      else if (route.kind === 'exec' && route.action === 'start') await this.requireOwnedExec(route.id);
      else if (route.kind === 'buildkit') throw new Refused(refuse(403, BUILDKIT_REFUSED));
      else {
        throw new Refused(route.kind === 'denied' ? deniedEndpoint(route.endpoint) : refuse(403, `${req.method} ${url.pathname} can't be hijacked`));
      }
    } catch (e) {
      const r = e instanceof Refused ? e.refusal : refuse(500, e instanceof Error ? e.message : String(e));
      const body = JSON.stringify({ message: r.message });
      socket.end(
        `HTTP/1.1 ${r.status} ${http.STATUS_CODES[r.status] ?? 'Error'}\r\nContent-Type: application/json\r\n` +
          `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
      );
      return;
    }
    const up = net.connect(this.opts.upstreamSocket);
    const lines = [`${req.method} ${target} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    up.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length) up.write(head);
    splice(socket, up, isNamedPipe(this.opts.upstreamSocket) ? 'message' : 'shutdown');
  }
}

export function isNamedPipe(path: string): boolean {
  return path.startsWith('\\\\.\\pipe\\');
}

/**
 * Pipes a hijacked stream both ways. The client's end reaches the daemon as a half-close while the daemon's output
 * keeps flowing; a clean end lets the other side flush, and only an error or an abort destroys both.
 * `message`: libuv closes a named pipe 50 ms after a write shutdown, so the half-close is sent as a zero-length
 * message instead, which winio reads as CloseWrite.
 */
export function splice(client: Duplex, up: Duplex, halfClose: 'shutdown' | 'message'): void {
  const kill = () => {
    client.destroy();
    up.destroy();
  };
  client.on('error', kill);
  up.on('error', kill);
  client.pipe(up, { end: false });
  up.pipe(client);
  client.on('end', () => {
    if (halfClose === 'shutdown') up.end();
    else up.write(Buffer.alloc(0));
  });
  client.on('close', () => {
    if (!client.readableEnded) up.destroy();
  });
  up.on('close', () => {
    if (!client.writableEnded) client.destroy();
  });
}
