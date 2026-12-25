// Per-workspace loopback HTTP proxy for the in-app browser (D230). Only the
// workspace's partition knows the credentials (main answers its `login`
// event); every upstream connection is opened by `dial`, which in the app is
// a broker DIAL {host} from inside the workspace container (D231).

import net from 'node:net';
import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { splice } from '../portforward.js';
import { errorResponse, headEnd, MAX_HEAD_BYTES, parseProxyHead, ProxyError, proxyAuthOk, routeRequest } from './proxyHead.js';

export type ProxyDial = (host: string, port: number) => Promise<Duplex>;

const HEAD_TIMEOUT_MS = 30_000;

export class BrowserProxy {
  readonly username = 'fleet';
  readonly password = randomBytes(32).toString('hex');
  private readonly server: net.Server;
  private readonly sockets = new Set<net.Socket>();
  private listening: Promise<number> | null = null;

  constructor(private readonly dial: ProxyDial, private readonly onError?: (err: Error) => void) {
    this.server = net.createServer((socket) => this.accept(socket));
  }

  /** Bound port on 127.0.0.1 (listens on first call). */
  port(): Promise<number> {
    this.listening ??= new Promise<number>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address();
        if (addr && typeof addr === 'object') resolve(addr.port);
        else reject(new Error('browser proxy: no listen address'));
      });
    });
    return this.listening;
  }

  close(): void {
    this.server.close();
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
  }

  private accept(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(HEAD_TIMEOUT_MS, () => socket.destroy());
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      const end = headEnd(buf);
      if (end < 0) {
        if (buf.length > MAX_HEAD_BYTES) this.fail(socket, new ProxyError(431, 'request head too large'));
        return;
      }
      socket.off('data', onData);
      socket.pause();
      socket.setTimeout(0);
      void this.handle(socket, buf.subarray(0, end), buf.subarray(end));
    };
    socket.on('data', onData);
  }

  private async handle(socket: net.Socket, rawHead: Buffer, rest: Buffer): Promise<void> {
    let upstream = null as Duplex | null;
    try {
      const head = parseProxyHead(rawHead.subarray(0, rawHead.length - 4).toString('latin1'));
      if (!proxyAuthOk(head, this.username, this.password)) throw new ProxyError(407, 'proxy authentication required');
      const route = routeRequest(head);
      try {
        upstream = await this.dial(route.host, route.port);
      } catch (err) {
        throw new ProxyError(502, `can't reach ${route.host}:${route.port}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (socket.destroyed) {
        upstream.destroy();
        return;
      }
      if (route.kind === 'connect') socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      else upstream.write(route.head);
      if (rest.length > 0) upstream.write(rest);
      splice(socket, upstream);
      socket.resume();
    } catch (err) {
      upstream?.destroy();
      this.fail(socket, err);
    }
  }

  private fail(socket: net.Socket, err: unknown): void {
    const e = err instanceof ProxyError ? err : new ProxyError(400, err instanceof Error ? err.message : String(err));
    if (e.status === 502) this.onError?.(e);
    if (!socket.destroyed) socket.end(errorResponse(e.status, e.message));
  }
}
