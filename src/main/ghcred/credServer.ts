// Transports for the workspace GitHub credential broker (D212). Linux/macOS: one
// Unix socket per workspace in its MCP leaf dir (`<userData>/mcp/<id>/cred.sock`),
// so which listener accepted is the caller's id. Windows: one loopback listener;
// the caller's MCP token, sent as a bearer, maps to its id. Either way the id never
// comes from the request body. `POST /token` only.
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import { MAX_BODY, type CredReply } from './credBroker.js';

export interface CredServerOptions {
  handle(workspaceId: string, rawBody: string): Promise<CredReply>;
  /** Host path of a workspace's socket. */
  socketPath(id: string): string;
  /** Windows: the workspace a bearer token belongs to. */
  resolveToken(token: string): string | null;
  onError?(err: Error, where: string): void;
}

export interface CredServers {
  ensureWorkspace(id: string): void;
  removeWorkspace(id: string): void;
  /** Windows: bind 127.0.0.1:port once. Resolves the bound port. */
  startTcp(port: number): Promise<number>;
  stop(): Promise<void>;
}

const REQUEST_TIMEOUT_MS = 20_000;

function send(res: ServerResponse, r: CredReply): void {
  if (r.body === undefined) {
    res.writeHead(r.status).end();
    return;
  }
  res.writeHead(r.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(r.body));
}

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    let raw = '';
    let over = false;
    req.setEncoding('utf8');
    req.on('data', (c: string) => {
      if (over) return;
      raw += c;
      if (raw.length > MAX_BODY) {
        over = true;
        resolve(null);
      }
    });
    req.on('end', () => !over && resolve(raw));
    req.on('error', () => resolve(null));
  });
}

export function createCredServers(opts: CredServerOptions): CredServers {
  const unix = new Map<string, Server>();
  let tcp: Server | null = null;

  const serve = (who: (req: IncomingMessage) => string | null) => async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || req.url !== '/token') {
      req.resume();
      send(res, { status: 404, body: { error: 'not found' } });
      return;
    }
    const id = who(req);
    if (!id) {
      // Before reading the body: an unauthenticated caller gets nothing more.
      res.writeHead(401, { connection: 'close' }).end();
      req.destroy();
      return;
    }
    const raw = await readBody(req);
    if (raw === null) {
      send(res, { status: 413, body: { error: 'request too large' } });
      return;
    }
    try {
      send(res, await opts.handle(id, raw));
    } catch (e) {
      opts.onError?.(e as Error, `handle ${id}`);
      send(res, { status: 500, body: { error: 'internal error' } });
    }
  };

  const make = (who: (req: IncomingMessage) => string | null): Server => {
    const s = createServer(serve(who));
    s.requestTimeout = REQUEST_TIMEOUT_MS;
    return s;
  };

  return {
    ensureWorkspace(id) {
      if (unix.has(id)) return;
      const path = opts.socketPath(id);
      try {
        mkdirSync(dirname(path), { recursive: true });
        if (existsSync(path)) unlinkSync(path);
      } catch {
        /* listen reports it */
      }
      const s = make(() => id);
      s.on('error', (e) => opts.onError?.(e, `listen ${id}`));
      s.listen(path, () => {
        try {
          chmodSync(path, 0o600);
        } catch (e) {
          opts.onError?.(e as Error, `chmod ${id}`);
        }
      });
      unix.set(id, s);
    },
    removeWorkspace(id) {
      const s = unix.get(id);
      if (!s) return;
      unix.delete(id);
      s.close();
      try {
        unlinkSync(opts.socketPath(id));
      } catch {
        /* already gone */
      }
    },
    startTcp(port) {
      if (tcp) {
        const a = tcp.address();
        return Promise.resolve(typeof a === 'object' && a ? a.port : port);
      }
      const s = make((req) => {
        const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '');
        return m ? opts.resolveToken(m[1]) : null;
      });
      tcp = s;
      return new Promise((resolve, reject) => {
        s.once('error', (e) => {
          opts.onError?.(e, `listen tcp ${port}`);
          tcp = null;
          reject(e);
        });
        s.listen(port, '127.0.0.1', () => {
          const a = s.address();
          resolve(typeof a === 'object' && a ? a.port : port);
        });
      });
    },
    async stop() {
      const all = [...unix.values(), ...(tcp ? [tcp] : [])];
      unix.clear();
      tcp = null;
      await Promise.all(all.map((s) => new Promise<void>((r) => s.close(() => r()))));
    }
  };
}
