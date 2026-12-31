// Parsing and routing for the browser's loopback proxy: one request head per
// client connection, either `CONNECT host:port` (https, wss) or an
// absolute-form `GET http://host:port/path` (plain http, ws upgrades).

import { timingSafeEqual } from 'node:crypto';

export const MAX_HEAD_BYTES = 64 * 1024;

export interface ProxyHead {
  method: string;
  target: string;
  version: string;
  /** In order, names as sent. */
  headers: Array<[string, string]>;
}

export type Route =
  | { kind: 'connect'; host: string; port: number }
  /** `head` is origin-form for the destination; `proxyHead` is absolute-form for a parent proxy. */
  | { kind: 'forward'; host: string; port: number; method: string; path: string; head: Buffer; proxyHead: Buffer };

export class ProxyError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Index just past the blank line ending the head, or -1. */
export function headEnd(buf: Buffer): number {
  const i = buf.indexOf('\r\n\r\n');
  return i < 0 ? -1 : i + 4;
}

export function parseProxyHead(raw: string): ProxyHead {
  const lines = raw.split('\r\n');
  const m = /^([A-Z]+) (\S+) (HTTP\/1\.[01])$/.exec(lines[0] ?? '');
  if (!m) throw new ProxyError(400, 'bad request line');
  const headers: Array<[string, string]> = [];
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const c = line.indexOf(':');
    if (c <= 0) throw new ProxyError(400, 'bad header');
    headers.push([line.slice(0, c).trim(), line.slice(c + 1).trim()]);
  }
  return { method: m[1], target: m[2], version: m[3], headers };
}

function header(head: ProxyHead, name: string): string | undefined {
  const lower = name.toLowerCase();
  return head.headers.find(([k]) => k.toLowerCase() === lower)?.[1];
}

/** Basic credentials match, compared in constant time. */
export function proxyAuthOk(head: ProxyHead, user: string, pass: string): boolean {
  const got = header(head, 'proxy-authorization');
  if (!got) return false;
  const m = /^Basic\s+(\S+)$/i.exec(got);
  if (!m) return false;
  const a = Buffer.from(Buffer.from(m[1], 'base64').toString('utf8'));
  const b = Buffer.from(`${user}:${pass}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

function parsePort(s: string): number {
  const n = Number(s);
  if (!/^\d{1,5}$/.test(s) || n < 1 || n > 65535) throw new ProxyError(400, 'bad port');
  return n;
}

/** `[::1]` → `::1`. */
function bareHost(h: string): string {
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
}

const HOP_BY_HOP = new Set(['proxy-authorization', 'proxy-connection', 'keep-alive', 'te', 'trailer']);

/**
 * Where a request goes, and for plain HTTP the head to send upstream
 * (origin-form, proxy headers stripped). One request per connection: the
 * upstream sees `Connection: close` unless the request is an upgrade.
 */
export function routeRequest(head: ProxyHead): Route {
  if (head.method === 'CONNECT') {
    const m = /^(\[[0-9a-fA-F:.]+\]|[^:[\]/]+):(\d+)$/.exec(head.target);
    if (!m) throw new ProxyError(400, 'bad CONNECT target');
    return { kind: 'connect', host: bareHost(m[1]), port: parsePort(m[2]) };
  }
  let url: URL;
  try {
    url = new URL(head.target);
  } catch {
    throw new ProxyError(400, 'proxy requests must use an absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'ws:') throw new ProxyError(400, `unsupported scheme ${url.protocol}`);
  if (url.username || url.password) throw new ProxyError(400, 'credentials in URL');
  const host = bareHost(url.hostname);
  const port = url.port ? parsePort(url.port) : 80;
  const upgrade = header(head, 'upgrade') !== undefined;
  const lines: string[] = [];
  let sawHost = false;
  for (const [k, v] of head.headers) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (lower === 'connection' && !upgrade) continue;
    if (lower === 'host') sawHost = true;
    lines.push(`${k}: ${v}`);
  }
  if (!sawHost) lines.unshift(`Host: ${url.host}`);
  if (!upgrade) lines.push('Connection: close');
  const absolute = `http://${url.host}${url.pathname}${url.search}`;
  const build = (target: string) => Buffer.from(`${[`${head.method} ${target} ${head.version}`, ...lines].join('\r\n')}\r\n\r\n`, 'latin1');
  return { kind: 'forward', host, port, method: head.method, path: url.pathname, head: build(`${url.pathname}${url.search}`), proxyHead: build(absolute) };
}

/** A CONNECT request for a parent proxy. */
export function connectHead(host: string, port: number): Buffer {
  const authority = `${host.includes(':') ? `[${host}]` : host}:${port}`;
  return Buffer.from(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`, 'latin1');
}

export interface ResponseHead {
  status: number;
  headers: Array<[string, string]>;
  /** Bytes of the head including the blank line. */
  length: number;
}

/** Parses a response head from the start of `buf`; null until the head is complete. */
export function parseResponseHead(buf: Buffer): ResponseHead | null {
  const end = headEnd(buf);
  if (end < 0) return null;
  const lines = buf.subarray(0, end - 4).toString('latin1').split('\r\n');
  const m = /^HTTP\/1\.[01] (\d{3})(?: .*)?$/.exec(lines[0] ?? '');
  if (!m) throw new ProxyError(502, 'bad response from the network gateway');
  const headers: Array<[string, string]> = [];
  for (const line of lines.slice(1)) {
    const c = line.indexOf(':');
    if (c > 0) headers.push([line.slice(0, c).trim(), line.slice(c + 1).trim()]);
  }
  return { status: Number(m[1]), headers, length: end };
}

/** The gateway's refusal text (`fleet: …`), or null for any other body.
 *  Gateway images built before the rename still say `claude-fleet: …`. */
export function gatewayRefusal(body: Buffer): string | null {
  const text = body.toString('utf8').trim();
  return text.startsWith('fleet:') || text.startsWith('claude-fleet:') ? text : null;
}

const REASONS: Record<number, string> = {
  400: 'Bad Request',
  403: 'Forbidden',
  407: 'Proxy Authentication Required',
  431: 'Request Header Fields Too Large',
  502: 'Bad Gateway'
};

/** A complete error response; 407 carries the Basic challenge Chromium answers via `login`. */
export function errorResponse(status: number, message: string): Buffer {
  const body = `${message}\n`;
  const extra = status === 407 ? 'Proxy-Authenticate: Basic realm="claude-fleet"\r\n' : '';
  return Buffer.from(
    `HTTP/1.1 ${status} ${REASONS[status] ?? 'Error'}\r\n${extra}Content-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    'utf8'
  );
}
