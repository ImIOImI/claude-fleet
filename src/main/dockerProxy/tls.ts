// The Windows Docker proxy transport (D238, D239): one loopback mTLS listener
// shared by every Docker-enabled workspace. A connection is handed to a
// workspace's DockerProxy only when its client cert chains to the app CA and
// its fingerprint is the one currently pinned for that workspace.

import type { Server } from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import type { CertPair } from './certs.js';

export interface TlsRouteTarget {
  attach(socket: Duplex): void;
}

export interface DockerTlsListenerOpts {
  route: (workspaceId: string) => TlsRouteTarget | undefined;
  onError?: (message: string) => void;
}

export interface TlsListenOpts {
  host: string;
  port: number;
  server: CertPair;
  caPem: string;
}

const HANDSHAKE_TIMEOUT_MS = 10_000;

export function portInUseMessage(port: number): string {
  return `Docker access couldn't start: port ${port} is in use (set CLAUDE_FLEET_DOCKER_TCP_PORT).`;
}

export class DockerTlsListener {
  private server: tls.Server | null = null;
  private readonly byFingerprint = new Map<string, string>();
  private readonly byId = new Map<string, string>();

  constructor(private readonly opts: DockerTlsListenerOpts) {}

  start(o: TlsListenOpts): Promise<void> {
    const server = tls.createServer({
      cert: o.server.certPem,
      key: o.server.keyPem,
      ca: o.caPem,
      requestCert: true,
      rejectUnauthorized: true,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      // As http.Server's own sockets: the CLI half-closes a hijacked attach (no stdin) and still reads its output.
      allowHalfOpen: true,
      minVersion: 'TLSv1.2'
    });
    server.on('secureConnection', (socket) => this.accept(socket));
    server.on('tlsClientError', (_e, socket) => socket.destroy());
    return new Promise((resolve, reject) => {
      server.once('error', (e: NodeJS.ErrnoException) => {
        reject(e.code === 'EADDRINUSE' ? new Error(portInUseMessage(o.port)) : e);
      });
      server.listen(o.port, o.host, () => {
        server.removeAllListeners('error');
        server.on('error', (e) => this.opts.onError?.(`docker TLS listener: ${e.message}`));
        this.server = server;
        resolve();
      });
    });
  }

  address(): ReturnType<Server['address']> {
    return this.server?.address() ?? null;
  }

  /** Makes `fingerprint` the only cert accepted for `workspaceId`. */
  pin(workspaceId: string, fingerprint: string): void {
    this.unpin(workspaceId);
    this.byFingerprint.set(fingerprint, workspaceId);
    this.byId.set(workspaceId, fingerprint);
  }

  unpin(workspaceId: string): void {
    const old = this.byId.get(workspaceId);
    if (old) this.byFingerprint.delete(old);
    this.byId.delete(workspaceId);
  }

  close(): void {
    this.server?.close();
    this.server = null;
    this.byFingerprint.clear();
    this.byId.clear();
  }

  private accept(socket: tls.TLSSocket): void {
    const fp = socket.getPeerCertificate()?.fingerprint256;
    const id = fp ? this.byFingerprint.get(fp) : undefined;
    const target = id ? this.opts.route(id) : undefined;
    if (!target) {
      socket.destroy();
      return;
    }
    target.attach(socket);
  }
}
