// Client for the gatekeeper control API (CONTRACT.md): HTTP/1.1 over a Unix
// socket (Linux/macOS) or mTLS on host loopback (Windows).

import http from 'node:http';
import https from 'node:https';
import type { GatewayState } from './state.js';

export type ControlTransport =
  | { kind: 'unix'; socketPath: string }
  | { kind: 'tls'; host: string; port: number; ca: string; cert: string; key: string };

export interface GatekeeperHealth {
  ok: boolean;
  version?: string;
  envoy?: { running: boolean; restarts: number };
  stateRevision?: number;
  /** CONTRACT v2+; absent on a v1 gateway. */
  contract?: number;
}

export type GatewaySubjectName = 'workspace' | 'containers';

export interface AskEvent {
  type: 'ask';
  askId: string;
  workspaceId: string;
  subject: GatewaySubjectName;
  destination: string;
  addresses?: string[];
  category: 'internet' | 'local';
  at: number | string;
}

export interface DecisionEvent {
  type: 'decision';
  askId?: string;
  workspaceId: string;
  subject: GatewaySubjectName;
  destination: string;
  decision: 'allow' | 'deny' | 'timeout';
  source: 'policy' | 'grant' | 'app';
  /** v2: `require-tls` (deny) or `tls-exempt` (allow). */
  reason?: string;
  at: number | string;
}

export interface ConnectionEvent {
  type: 'connection';
  workspaceId: string;
  subject: GatewaySubjectName;
  destination: string;
  bytesUp: number;
  bytesDown: number;
  durationMs: number;
  at: number | string;
}

export type GatekeeperEvent = AskEvent | DecisionEvent | ConnectionEvent;

export class StaleRevisionError extends Error {
  constructor(readonly sent: number, readonly current?: number) {
    super(`gatekeeper rejected state revision ${sent} as stale${current !== undefined ? ` (at ${current})` : ''}`);
  }
}

export class ControlHttpError extends Error {
  constructor(readonly status: number, body: string) {
    super(`gatekeeper control: HTTP ${status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
}

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_LINE = 1 << 20;

function requestOptions(t: ControlTransport, method: string, path: string, headers: Record<string, string>): https.RequestOptions {
  if (t.kind === 'unix') return { socketPath: t.socketPath, method, path, headers };
  return { host: t.host, port: t.port, method, path, headers, ca: t.ca, cert: t.cert, key: t.key, minVersion: 'TLSv1.2', agent: false };
}

function send(t: ControlTransport, method: string, path: string, headers: Record<string, string>) {
  return (t.kind === 'unix' ? http.request : https.request)(requestOptions(t, method, path, headers));
}

export class GatekeeperClient {
  constructor(private readonly transport: ControlTransport, private readonly timeoutMs = REQUEST_TIMEOUT_MS) {}

  request(method: string, path: string, body?: unknown): Promise<{ status: number; body: string }> {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const headers: Record<string, string> = { accept: 'application/json' };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    return new Promise((resolve, reject) => {
      const req = send(this.transport, method, path, headers);
      req.setTimeout(this.timeoutMs, () => req.destroy(new Error(`gatekeeper control: ${method} ${path} timed out`)));
      req.on('error', reject);
      req.on('response', (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.end(payload);
    });
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await this.request(method, path, body);
    if (r.status < 200 || r.status >= 300) throw new ControlHttpError(r.status, r.body);
    return (r.body ? JSON.parse(r.body) : {}) as T;
  }

  health(): Promise<GatekeeperHealth> {
    return this.json('GET', '/v1/health');
  }

  async putState(state: GatewayState): Promise<{ stateRevision: number }> {
    const r = await this.request('PUT', '/v1/state', state);
    if (r.status === 409) {
      let current: number | undefined;
      try {
        const n = (JSON.parse(r.body) as { stateRevision?: unknown }).stateRevision;
        if (typeof n === 'number') current = n;
      } catch {
        /* body is optional */
      }
      throw new StaleRevisionError(state.revision, current);
    }
    if (r.status < 200 || r.status >= 300) throw new ControlHttpError(r.status, r.body);
    return JSON.parse(r.body || '{}') as { stateRevision: number };
  }

  async decideAsk(askId: string, decision: 'allow' | 'deny'): Promise<void> {
    await this.json('POST', `/v1/asks/${encodeURIComponent(askId)}`, { decision });
  }

  /** Opens `GET /v1/events`; resolves once the stream is open. `onClose` fires exactly once when it ends. */
  openEvents(onEvent: (e: GatekeeperEvent) => void, onClose: (err?: Error) => void): Promise<{ close(): void }> {
    return new Promise((resolve, reject) => {
      let opened = false;
      let closed = false;
      const finish = (err?: Error) => {
        if (closed) return;
        closed = true;
        if (opened) onClose(err);
        else reject(err ?? new Error('gatekeeper events: closed before open'));
      };
      const req = send(this.transport, 'GET', '/v1/events', { accept: 'application/x-ndjson' });
      req.on('error', (e) => finish(e));
      req.on('response', (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish(new ControlHttpError(res.statusCode ?? 0, ''));
          return;
        }
        opened = true;
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buf += chunk;
          if (buf.length > MAX_LINE && !buf.includes('\n')) {
            req.destroy(new Error('gatekeeper events: line too long'));
            return;
          }
          let nl: number;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch {
              continue;
            }
            if (parsed && typeof (parsed as { type?: unknown }).type === 'string') onEvent(parsed as GatekeeperEvent);
          }
        });
        res.on('end', () => finish());
        res.on('close', () => finish());
        res.on('error', (e) => finish(e));
        resolve({ close: () => req.destroy() });
      });
      req.end();
    });
  }
}

export interface EventsSubscription {
  close(): void;
}

export interface SubscribeOpts {
  onEvent: (e: GatekeeperEvent) => void;
  /** After each (re)connect: the app re-PUTs state here, since gatekeeper may have restarted. */
  onConnect?: () => void;
  onDisconnect?: (err?: Error) => void;
  minDelayMs?: number;
  maxDelayMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

/** `GET /v1/events` with reconnect and exponential backoff (reset on a successful open). */
export function subscribeEvents(client: Pick<GatekeeperClient, 'openEvents'>, opts: SubscribeOpts): EventsSubscription {
  const min = opts.minDelayMs ?? 500;
  const max = opts.maxDelayMs ?? 30_000;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
  let delay = min;
  let stopped = false;
  let timer: unknown = null;
  let current: { close(): void } | null = null;

  const retry = (err?: Error) => {
    current = null;
    if (stopped) return;
    opts.onDisconnect?.(err);
    timer = setTimer(connect, delay);
    delay = Math.min(delay * 2, max);
  };

  function connect(): void {
    timer = null;
    if (stopped) return;
    client.openEvents(opts.onEvent, (err) => retry(err)).then(
      (sub) => {
        if (stopped) {
          sub.close();
          return;
        }
        current = sub;
        delay = min;
        opts.onConnect?.();
      },
      (err: Error) => retry(err)
    );
  }

  connect();
  return {
    close() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      current?.close();
      current = null;
    }
  };
}
