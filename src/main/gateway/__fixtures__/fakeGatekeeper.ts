// A minimal gatekeeper control API (CONTRACT.md) for tests: health, state with
// revision checks, an NDJSON events stream the test can write to, and asks.

import http from 'node:http';
import type { ServerResponse } from 'node:http';

export class FakeGatekeeper {
  stateRevision = 0;
  states: { revision: number; workspaces: unknown[] }[] = [];
  decisions: { askId: string; decision: string }[] = [];
  streams = new Set<ServerResponse>();
  readonly server: http.Server;

  constructor() {
    this.server = http.createServer((req, res) => this.handle(req, res));
  }

  listen(target: string | { port: number; host: string }): Promise<void> {
    return new Promise((resolve) => {
      if (typeof target === 'string') this.server.listen(target, resolve);
      else this.server.listen(target.port, target.host, resolve);
    });
  }

  emit(event: unknown): void {
    for (const s of this.streams) s.write(`${JSON.stringify(event)}\n`);
  }

  dropStreams(): void {
    for (const s of this.streams) s.destroy();
    this.streams.clear();
  }

  close(): Promise<void> {
    this.dropStreams();
    return new Promise((r) => this.server.close(() => r()));
  }

  handle(req: http.IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      const json = (status: number, v: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      if (req.method === 'GET' && req.url === '/v1/health') return json(200, { ok: true, version: 'test', envoy: { running: true, restarts: 0 }, stateRevision: this.stateRevision });
      if (req.method === 'PUT' && req.url === '/v1/state') {
        if (typeof body?.revision !== 'number' || body.revision < this.stateRevision) return json(409, { error: 'stale revision', stateRevision: this.stateRevision });
        this.stateRevision = body.revision;
        this.states.push(body);
        return json(200, { stateRevision: this.stateRevision });
      }
      if (req.method === 'GET' && req.url === '/v1/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.flushHeaders();
        this.streams.add(res);
        res.on('close', () => this.streams.delete(res));
        return;
      }
      const ask = /^\/v1\/asks\/([^/]+)$/.exec(req.url ?? '');
      if (req.method === 'POST' && ask) {
        this.decisions.push({ askId: decodeURIComponent(ask[1]), decision: body?.decision });
        return json(200, {});
      }
      json(404, { error: 'not found' });
    });
  }
}
