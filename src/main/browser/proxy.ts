// Per-workspace loopback HTTP proxy for the in-app browser (D230). Only the
// workspace's partition knows the credentials (main answers its `login`
// event); every upstream connection is opened by `dial`, which in the app is
// a broker DIAL {host} from inside the workspace container (D231), or, when
// `parent` names one, by a connection to a parent HTTP proxy (the network
// gateway, D259) that is then sent the request in proxy form.

import net from 'node:net';
import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { splice } from '../portforward.js';
import {
  connectHead,
  errorResponse,
  gatewayRefusal,
  headEnd,
  MAX_HEAD_BYTES,
  parseProxyHead,
  parseResponseHead,
  ProxyError,
  proxyAuthOk,
  routeRequest,
  type ResponseHead
} from './proxyHead.js';

export type ProxyDial = (host: string, port: number) => Promise<Duplex>;

export interface ParentProxy {
  dial(): Promise<Duplex>;
  /** For error messages, e.g. "the network gateway". */
  label: string;
}

export interface BrowserProxyOptions {
  onError?(err: Error): void;
  /** A parent proxy for `host:port`, or null to dial it directly. Throwing refuses the request. */
  parent?(host: string, port: number): Promise<ParentProxy | null>;
  /** The parent refused `host:port` with a `claude-fleet:` message. */
  onRefused?(host: string, port: number, message: string): void;
  /** A host main answers itself (image tabs): never dialed; CONNECT to it is refused. */
  local?: { host: string; respond(method: string, path: string): Promise<Buffer> };
}

const HEAD_TIMEOUT_MS = 30_000;
/** Refusal bodies are one line; anything longer is relayed without inspection. */
const MAX_SNIFF_BODY = 8 * 1024;

interface Sniffed {
  head: ResponseHead | null;
  /** Everything read so far, head included. */
  buffered: Buffer;
  ended: boolean;
}

/**
 * Reads a response head (and, for a short 403, its body) from `upstream`,
 * then pauses it. Resolves early with `ended` when the stream ends, fails or is destroyed.
 */
function sniffResponse(upstream: Duplex): Promise<Sniffed> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const finish = (head: ResponseHead | null, ended: boolean): void => {
      upstream.off('data', onData);
      upstream.off('end', onEnd);
      upstream.off('error', onEnd);
      upstream.off('close', onEnd);
      if (!ended) upstream.pause();
      resolve({ head, buffered, ended });
    };
    const onEnd = (): void => {
      let head: ResponseHead | null = null;
      try {
        head = parseResponseHead(buffered);
      } catch {
        head = null;
      }
      finish(head, true);
    };
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      let head: ResponseHead | null;
      try {
        head = parseResponseHead(buffered);
      } catch (err) {
        upstream.off('data', onData);
        upstream.off('end', onEnd);
        upstream.off('error', onEnd);
        upstream.off('close', onEnd);
        reject(err);
        return;
      }
      if (!head) {
        if (buffered.length > MAX_HEAD_BYTES) finish(null, false);
        return;
      }
      const len = Number(headerOf(head, 'content-length'));
      if (head.status === 403 && Number.isInteger(len) && len <= MAX_SNIFF_BODY && buffered.length < head.length + len) return;
      finish(head, false);
    };
    upstream.on('data', onData);
    upstream.on('end', onEnd);
    upstream.on('error', onEnd);
    upstream.on('close', onEnd);
  });
}

function headerOf(head: ResponseHead, name: string): string | undefined {
  return head.headers.find(([k]) => k.toLowerCase() === name)?.[1];
}

function refusalOf(s: Sniffed): string | null {
  if (!s.head || s.head.status !== 403) return null;
  return gatewayRefusal(s.buffered.subarray(s.head.length));
}

export class BrowserProxy {
  readonly username = 'fleet';
  readonly password = randomBytes(32).toString('hex');
  private readonly server: net.Server;
  private readonly sockets = new Set<net.Socket>();
  private listening: Promise<number> | null = null;

  constructor(private readonly dial: ProxyDial, private readonly opts: BrowserProxyOptions = {}) {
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
      const local = this.opts.local;
      if (local && route.host.toLowerCase() === local.host) {
        if (route.kind === 'connect') throw new ProxyError(403, `${local.host} is http only`);
        const res = await local.respond(route.method, route.path);
        if (!socket.destroyed) socket.end(res);
        return;
      }
      let parent: ParentProxy | null = null;
      try {
        parent = (await this.opts.parent?.(route.host, route.port)) ?? null;
        upstream = await (parent ? parent.dial() : this.dial(route.host, route.port));
      } catch (err) {
        const via = parent ? ` through ${parent.label}` : '';
        throw new ProxyError(502, `can't reach ${route.host}:${route.port}${via}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (socket.destroyed) {
        upstream.destroy();
        return;
      }
      if (parent) {
        await this.viaParent(socket, upstream, parent, route, rest);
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

  /** Sends the request to a parent proxy in proxy form; a `claude-fleet:` refusal is reported, then relayed. */
  private async viaParent(
    socket: net.Socket,
    upstream: Duplex,
    parent: ParentProxy,
    route: ReturnType<typeof routeRequest>,
    rest: Buffer
  ): Promise<void> {
    if (route.kind === 'connect') {
      upstream.write(connectHead(route.host, route.port));
      const s = await sniffResponse(upstream);
      if (s.head?.status === 200) {
        if (socket.destroyed) return void upstream.destroy();
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const early = s.buffered.subarray(s.head.length);
        if (early.length > 0) socket.write(early);
        if (rest.length > 0) upstream.write(rest);
        if (s.ended) {
          socket.end();
          return;
        }
        splice(socket, upstream);
        socket.resume();
        return;
      }
      upstream.destroy();
      const refusal = refusalOf(s);
      if (refusal) {
        this.opts.onRefused?.(route.host, route.port, refusal);
        throw new ProxyError(403, refusal);
      }
      throw new ProxyError(502, `${parent.label} answered ${s.head ? s.head.status : 'with no response'} for ${route.host}:${route.port}`);
    }
    // The request body flows while the response head is read, so a large upload can't stall it.
    let done = false;
    const teardown = (graceful = false): void => {
      if (done) return;
      done = true;
      upstream.destroy();
      if (graceful) socket.end();
      else socket.destroy();
    };
    socket.on('close', () => teardown());
    socket.on('error', () => teardown());
    upstream.on('error', () => teardown());
    upstream.write(route.proxyHead);
    if (rest.length > 0) upstream.write(rest);
    socket.pipe(upstream);
    const s = await sniffResponse(upstream);
    const refusal = refusalOf(s);
    if (refusal) this.opts.onRefused?.(route.host, route.port, refusal);
    if (done) return;
    if (s.buffered.length > 0) socket.write(s.buffered);
    if (s.ended) return teardown(true);
    upstream.on('end', () => teardown(true));
    upstream.pipe(socket, { end: false });
  }

  private fail(socket: net.Socket, err: unknown): void {
    const e = err instanceof ProxyError ? err : new ProxyError(400, err instanceof Error ? err.message : String(err));
    if (e.status === 502) this.opts.onError?.(e);
    if (!socket.destroyed) socket.end(errorResponse(e.status, e.message));
  }
}
