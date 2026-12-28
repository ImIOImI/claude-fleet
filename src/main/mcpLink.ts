// Windows MCP TLS listener for linked workspaces (D280): the gateway connects
// with its client cert (gateway CA, SAN URI spiffe://fleet/gateway) and a PROXY
// v2 header whose TLV 0xE0 names the workspace; the token line that follows
// must map to that same workspace.

import net from 'node:net';
import tls from 'node:tls';
import { Duplex } from 'node:stream';

export const PROXY_V2_SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);
export const TLV_WORKSPACE_ID = 0xe0;
const HEADER_FIXED = 16;
const MAX_HEADER = 4096;
const HANDSHAKE_TIMEOUT_MS = 10_000;

export type ProxyV2Result =
  | { kind: 'more' }
  | { kind: 'bad'; reason: string }
  | { kind: 'ok'; length: number; tlvs: Map<number, Buffer> };

/** Parses a PROXY protocol v2 header at the start of `buf`. */
export function parseProxyV2(buf: Buffer): ProxyV2Result {
  const sig = Math.min(buf.length, PROXY_V2_SIGNATURE.length);
  if (!buf.subarray(0, sig).equals(PROXY_V2_SIGNATURE.subarray(0, sig))) return { kind: 'bad', reason: 'no PROXY v2 signature' };
  if (buf.length < HEADER_FIXED) return { kind: 'more' };
  if (buf[12] >> 4 !== 2) return { kind: 'bad', reason: 'unsupported PROXY version' };
  const len = buf.readUInt16BE(14);
  if (HEADER_FIXED + len > MAX_HEADER) return { kind: 'bad', reason: 'PROXY header too long' };
  if (buf.length < HEADER_FIXED + len) return { kind: 'more' };
  const family = buf[13] >> 4;
  const addrLen = family === 1 ? 12 : family === 2 ? 36 : family === 3 ? 216 : 0;
  if (addrLen > len) return { kind: 'bad', reason: 'PROXY address block truncated' };
  const tlvs = new Map<number, Buffer>();
  let at = HEADER_FIXED + addrLen;
  const end = HEADER_FIXED + len;
  while (at < end) {
    if (at + 3 > end) return { kind: 'bad', reason: 'PROXY TLV truncated' };
    const type = buf[at];
    const tlen = buf.readUInt16BE(at + 1);
    if (at + 3 + tlen > end) return { kind: 'bad', reason: 'PROXY TLV truncated' };
    tlvs.set(type, Buffer.from(buf.subarray(at + 3, at + 3 + tlen)));
    at += 3 + tlen;
  }
  return { kind: 'ok', length: end, tlvs };
}

/** A PROXY v2 PROXY/TCP4 header carrying the workspace TLV (tests and tools). */
export function encodeProxyV2(workspaceId: string): Buffer {
  const value = Buffer.from(workspaceId, 'utf8');
  const tlv = Buffer.concat([Buffer.from([TLV_WORKSPACE_ID, value.length >> 8, value.length & 0xff]), value]);
  const addr = Buffer.from([127, 0, 0, 1, 127, 0, 0, 1, 0, 0, 0, 0]);
  const len = addr.length + tlv.length;
  return Buffer.concat([PROXY_V2_SIGNATURE, Buffer.from([0x21, 0x11, len >> 8, len & 0xff]), addr, tlv]);
}

export type LinkedCaller = { ok: true; id: string } | { ok: false; reason: 'unknown-token' | 'mismatch'; tokenId?: string };

/** The token's workspace, only when it is the one the gateway named. */
export function linkedCaller(token: string, expectedId: string, tokenToId: (t: string) => string | undefined): LinkedCaller {
  const id = tokenToId(token);
  if (!id) return { ok: false, reason: 'unknown-token' };
  if (id.toLowerCase() !== expectedId.toLowerCase()) return { ok: false, reason: 'mismatch', tokenId: id };
  return { ok: true, id };
}

/** Whether the peer cert carries the gateway's SAN URI. `authorized` already proved the chain. */
export function isGatewayPeer(peer: tls.PeerCertificate | null | undefined, san: string): boolean {
  const alt = peer?.subjectaltname ?? '';
  return alt.split(',').some((s) => s.trim() === `URI:${san}`);
}

export interface LinkListenerOptions {
  cert: string;
  key: string;
  /** The gateway CA; peer certs must chain to it. */
  ca: string;
  peerSan: string;
  /** A verified, identified connection: `workspaceId` comes from the PROXY TLV. */
  onConnection(sock: tls.TLSSocket, workspaceId: string): void;
  onReject(reason: string): void;
}

function readHeader(stream: Duplex, onDone: (r: { id: string; rest: Buffer } | { error: string }) => void): void {
  let buf = Buffer.alloc(0);
  let done = false;
  const finish = (r: { id: string; rest: Buffer } | { error: string }) => {
    if (done) return;
    done = true;
    stream.off('data', onData);
    stream.off('end', onEnd);
    onDone(r);
  };
  const onEnd = () => finish({ error: 'closed before the PROXY header' });
  const onData = (c: Buffer) => {
    buf = Buffer.concat([buf, c]);
    const r = parseProxyV2(buf);
    if (r.kind === 'more') return;
    stream.pause();
    if (r.kind === 'bad') return finish({ error: r.reason });
    const id = r.tlvs.get(TLV_WORKSPACE_ID)?.toString('utf8').trim();
    if (!id) return finish({ error: 'PROXY header has no workspace TLV' });
    finish({ id, rest: buf.subarray(r.length) });
  };
  stream.on('data', onData);
  stream.on('end', onEnd);
}

/** `raw` with `head` replayed first, as a Duplex TLS can wrap. */
function prefixed(raw: net.Socket, head: Buffer): Duplex {
  const d = new Duplex({
    read() {
      raw.resume();
    },
    write(chunk, _enc, cb) {
      raw.write(chunk, cb);
    },
    final(cb) {
      raw.end();
      cb();
    },
    destroy(err, cb) {
      raw.destroy(err ?? undefined);
      cb(err);
    }
  });
  if (head.length) d.push(head);
  raw.on('data', (c: Buffer) => {
    if (!d.push(c)) raw.pause();
  });
  raw.on('end', () => d.push(null));
  raw.on('error', (e) => d.destroy(e));
  raw.on('close', () => d.destroy());
  return d;
}

/**
 * The connection handler. Envoy's upstream PROXY transport socket sends the
 * header in plain text before the ClientHello; a header inside TLS is also accepted.
 */
export function linkConnectionHandler(o: LinkListenerOptions): (raw: net.Socket) => void {
  // A tls.Server per connection: only its 'connection' path computes `authorized` and enforces rejectUnauthorized.
  const secure = (stream: Duplex, after: (s: tls.TLSSocket) => void, rawSock: net.Socket) => {
    const srv = tls.createServer({ cert: o.cert, key: o.key, ca: o.ca, minVersion: 'TLSv1.2', requestCert: true, rejectUnauthorized: true }, (s) => {
      if (!s.authorized || !isGatewayPeer(s.getPeerCertificate(), o.peerSan)) {
        o.onReject('peer is not the gateway');
        s.destroy();
        return;
      }
      s.on('error', () => s.destroy());
      after(s);
    });
    srv.on('tlsClientError', (e) => {
      o.onReject(`TLS: ${e.message}`);
      rawSock.destroy();
    });
    srv.emit('connection', stream);
  };
  return (raw) => {
    raw.on('error', () => raw.destroy());
    const timer = setTimeout(() => {
      o.onReject('handshake timed out');
      raw.destroy();
    }, HANDSHAKE_TIMEOUT_MS);
    timer.unref?.();
    const ready = (s: tls.TLSSocket, id: string) => {
      clearTimeout(timer);
      o.onConnection(s, id);
      s.resume();
    };
    raw.once('data', (first: Buffer) => {
      raw.pause();
      if (first[0] === 0x16) {
        secure(prefixed(raw, first), (s) =>
          readHeader(s, (r) => {
            if ('error' in r) {
              o.onReject(r.error);
              s.destroy();
              return;
            }
            if (r.rest.length) s.unshift(r.rest);
            ready(s, r.id);
          }), raw);
        return;
      }
      raw.unshift(first);
      readHeader(raw, (r) => {
        if ('error' in r) {
          o.onReject(r.error);
          raw.destroy();
          return;
        }
        secure(prefixed(raw, r.rest), (s) => ready(s, r.id), raw);
      });
      raw.resume();
    });
  };
}

export function createLinkListener(o: LinkListenerOptions): net.Server {
  return net.createServer(linkConnectionHandler(o));
}
