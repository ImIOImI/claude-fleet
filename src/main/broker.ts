// Host-side client for the in-container broker daemon.
//
// The broker (broker/cmd/broker, see //broker) owns every claude PTY
// in a workspace and serves them over a Unix socket bind-mounted from
// the host. This module is the thin TS counterpart that opens the
// socket, speaks the wire protocol, and exposes a Duplex stream the
// rest of the app can use as if it were talking directly to a PTY.
//
// One BrokerClient per attached terminal session. Cheap by design —
// Unix sockets are; the broker side multiplexes already; we don't try
// to share a single host-side socket across sessions because it would
// add a fan-out layer for no real win.
//
// Frame format MUST match proto.go exactly:
//
//   [u32 totalLen BE][u8 type][payload]
//
//   totalLen counts type + payload (≥1).
//   payload schema depends on type:
//     control frames     → JSON
//     INPUT/OUTPUT/HISTORY → [u32 channel BE][bytes]
//     RESIZE             → [u32 channel BE][u16 cols BE][u16 rows BE]

import net from 'node:net';
import tls from 'node:tls';
import { Duplex } from 'node:stream';
import { EventEmitter } from 'node:events';

export enum FrameType {
  CREATE = 0x01,
  CREATED = 0x02,
  ATTACH = 0x03,
  ATTACHED = 0x04,
  DETACH = 0x05,
  DETACHED = 0x06,
  CLOSE = 0x07,
  CLOSED = 0x08,
  ENDED = 0x09,
  LIST = 0x0a,
  SESSIONS = 0x0b,
  INPUT = 0x10,
  OUTPUT = 0x11,
  HISTORY = 0x12,
  RESIZE = 0x13,
  DIAL = 0x14,
  DIALED = 0x15,
  LISTPORTS = 0x16,
  PORTS = 0x17,
  KILLPORT = 0x18,
  KILLED = 0x19,
  STATUS = 0x1a,
  STATE = 0x1b,
  WATCH = 0x1c,
  DRAIN = 0x1d,
  NOTICE = 0x1e,
  RESULT = 0x1f,
  RESULTED = 0x20,
  AUTH = 0x21
}

export const MAX_FRAME_PAYLOAD = 1 << 20; // mirror proto.MaxFramePayload
/** INPUT body bytes per frame; the payload also carries a u32 channel. */
const MAX_INPUT_CHUNK = MAX_FRAME_PAYLOAD - 4;

/** Timeout for control-RPC responses. See `rpc()` for the rationale. */
export const RPC_TIMEOUT_MS = 30_000;

/**
 * Splits a stream of socket bytes into discrete frames. Push raw
 * chunks; pull complete frames via the iterator returned by `consume`.
 */
export class FrameReader {
  // Buffer<ArrayBufferLike> is the broader type that's compatible with
  // both Buffer.alloc() and Buffer.concat()/subarray() return shapes in
  // @types/node 22+. Without the explicit annotation the field gets
  // inferred as the narrower Buffer<ArrayBuffer> and later assignments
  // fail the variance check.
  private buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  push(chunk: Buffer): void {
    if (this.buf.length === 0) {
      this.buf = chunk;
      return;
    }
    this.buf = Buffer.concat([this.buf, chunk]);
  }

  *consume(): IterableIterator<{ type: FrameType; payload: Buffer }> {
    for (;;) {
      if (this.buf.length < 4) return;
      const totalLen = this.buf.readUInt32BE(0);
      if (totalLen === 0) {
        throw new Error('broker: zero-length frame');
      }
      if (totalLen - 1 > MAX_FRAME_PAYLOAD) {
        throw new Error(`broker: frame payload ${totalLen - 1} exceeds max ${MAX_FRAME_PAYLOAD}`);
      }
      if (this.buf.length < 4 + totalLen) return;
      const type = this.buf[4] as FrameType;
      const payload = this.buf.subarray(5, 4 + totalLen);
      // Copy the payload before advancing — the underlying buffer slice
      // would otherwise alias future reuse of the storage.
      const out = Buffer.from(payload);
      this.buf = this.buf.subarray(4 + totalLen);
      yield { type, payload: out };
    }
  }
}

export function encodeFrame(type: FrameType, payload: Buffer): Buffer {
  const totalLen = payload.length + 1;
  const out = Buffer.allocUnsafe(4 + totalLen);
  out.writeUInt32BE(totalLen, 0);
  out[4] = type;
  payload.copy(out, 5);
  return out;
}

export function encodeJSONFrame(type: FrameType, value: unknown): Buffer {
  return encodeFrame(type, Buffer.from(JSON.stringify(value), 'utf8'));
}

export function encodeChannelData(channel: number, body: Buffer): Buffer {
  const out = Buffer.allocUnsafe(4 + body.length);
  out.writeUInt32BE(channel, 0);
  body.copy(out, 4);
  return out;
}

export function decodeChannelData(payload: Buffer): { channel: number; body: Buffer } {
  if (payload.length < 4) throw new Error('broker: channel-data frame too short');
  return { channel: payload.readUInt32BE(0), body: payload.subarray(4) };
}

export function encodeResize(channel: number, cols: number, rows: number): Buffer {
  const out = Buffer.allocUnsafe(8);
  out.writeUInt32BE(channel, 0);
  out.writeUInt16BE(cols, 4);
  out.writeUInt16BE(rows, 6);
  return out;
}

interface CreateResponse {
  id: string;
  ok: boolean;
  error?: string;
}

interface AttachResponse {
  channel: number;
  ok: boolean;
  error?: string;
}

export interface ChannelResponse {
  channel: number;
  ok: boolean;
  error?: string;
}

interface DialResponse {
  channel: number;
  ok: boolean;
  error?: string;
}

export interface SessionInfo {
  id: string;
  alive: boolean;
  /** exit | drain-idle | drain-interrupted | drain-killed, once ended (drain-capable brokers). */
  ended?: string;
  shell?: boolean;
}

export type DrainPhase = 'serving' | 'draining' | 'done';
export interface BrokerStateSession { id: string; alive: boolean; headless?: boolean; ended?: string; shell?: boolean }
/** Times are epoch ms, present once a drain started. */
export interface BrokerState { instance: string; phase: DrainPhase; features?: string[]; startedAt?: number; softAt?: number; hardAt?: number; sessions: BrokerStateSession[] }
/** End reasons that cut a turn short (the drain's Esc/SIGINT, or its hard stop). */
/** STATE.features entry of a broker that accepts `CREATE {shell: true}`. */
export const FEATURE_SHELL = 'shell';
export const SHELL_TOO_OLD = 'Recreate the workspace to use shell tabs (runner image too old)';
export const SHELL_CONTAINER_ONLY = 'Shell tabs are only available in container workspaces';
/** STATE.features entry of a broker whose DIAL accepts `host`/`allow`/`deny`. */
export const FEATURE_DIAL_HOST = 'dial-host';
export const BROWSER_TOO_OLD = 'Recreate the workspace to use the browser (runner image too old)';
export const BROWSER_CONTAINER_ONLY = 'The browser is only available in container workspaces';
/** A non-container workspace's browser tab shows terminal images and reaches nothing else. */
export const BROWSER_IMAGES_ONLY = "Only images open in this workspace's browser tab (browsing needs a container workspace)";

/** DIAL `host` form: the broker resolves `host` in the container and dials it only if loopback, inside `allow`, or public; never `deny`. */
export interface DialTarget { host: string; allow: string[]; deny: string[] }

export const DRAIN_CUT_REASONS: ReadonlySet<string> = new Set(['drain-interrupted', 'drain-killed']);

const DRAIN_PHASES = new Set<string>(['serving', 'draining', 'done']);

/** A script session's request (D180); `run` and `exec` are exclusive. */
export interface BrokerScriptSpec { run?: string; exec?: string; env: Record<string, string>; dir: string; timeoutMs: number }
export interface BrokerScriptResult {
  ok: boolean; error?: string; alive: boolean; exitCode: number; timedOut: boolean; ended?: string;
  stdout: string; stderr: string; stdoutTruncated: boolean; stderrTruncated: boolean;
}

const b64 = (v: unknown): string => (typeof v === 'string' ? Buffer.from(v, 'base64').toString('utf8') : '');

export function parseScriptResult(raw: string): BrokerScriptResult {
  let o: Record<string, unknown> | null;
  try {
    o = JSON.parse(raw) as Record<string, unknown> | null;
  } catch {
    o = null;
  }
  if (!o || typeof o !== 'object' || typeof o.ok !== 'boolean') {
    return { ok: false, error: 'malformed RESULTED', alive: false, exitCode: -1, timedOut: false, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false };
  }
  return {
    ok: o.ok,
    ...(typeof o.error === 'string' && o.error ? { error: o.error.slice(0, 300) } : {}),
    alive: o.alive === true,
    exitCode: o.ok && typeof o.exitCode === 'number' && Number.isInteger(o.exitCode) ? o.exitCode : -1,
    timedOut: o.timedOut === true,
    ...(typeof o.ended === 'string' && o.ended ? { ended: o.ended } : {}),
    stdout: b64(o.stdout),
    stderr: b64(o.stderr),
    stdoutTruncated: o.stdoutTruncated === true,
    stderrTruncated: o.stderrTruncated === true
  };
}

/** Broker replies are untrusted (SPEC §9): an off-shape frame is null; an off-shape session entry is skipped. */
export function parseBrokerState(raw: string): BrokerState | null {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  const r = o as Record<string, unknown>;
  if (typeof r.instance !== 'string' || typeof r.phase !== 'string' || !Array.isArray(r.sessions)) return null;
  const sessions: BrokerStateSession[] = [];
  for (const s of r.sessions) {
    if (!s || typeof s !== 'object') continue;
    const x = s as Record<string, unknown>;
    if (typeof x.id !== 'string' || typeof x.alive !== 'boolean') continue;
    sessions.push({ id: x.id, alive: x.alive, ...(x.headless === true ? { headless: true } : {}), ...(typeof x.ended === 'string' ? { ended: x.ended } : {}), ...(x.shell === true ? { shell: true } : {}) });
  }
  // A phase from a newer broker is not serving: fail safe. Dropping the STATE would read as legacy (serving) after 5 s.
  const phase: DrainPhase = DRAIN_PHASES.has(r.phase) ? (r.phase as DrainPhase) : 'draining';
  const out: BrokerState = {
    instance: r.instance,
    phase,
    ...(Array.isArray(r.features) ? { features: r.features.filter((f): f is string => typeof f === 'string').slice(0, 32) } : {}),
    sessions
  };
  for (const k of ['startedAt', 'softAt', 'hardAt'] as const) {
    const v = r[k];
    if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) out[k] = v;
  }
  return out;
}

function parseNotice(raw: string): { channel: number; code: string } | null {
  try {
    const o = JSON.parse(raw) as Record<string, unknown> | null;
    if (o && Number.isSafeInteger(o.channel) && typeof o.code === 'string') return { channel: o.channel as number, code: o.code };
  } catch {
    // fall through
  }
  return null;
}

/** One listening container port; pid/cmdline are absent when the broker
 *  (or an old runner image's broker) couldn't attribute the socket. */
export interface BrokerPortInfo {
  port: number;
  pid?: number;
  cmdline?: string;
  /** Owning broker session id (ppid-ancestry attribution); absent when
   *  unresolved or on a pre-session-attribution broker. */
  session?: string;
}

/**
 * BrokerClient owns one socket connection to a workspace's broker.
 * Pending control RPCs (CREATE/ATTACH/DETACH/CLOSE/LIST) are tracked by
 * frame-type — only one of each can be in flight at once, which is fine
 * because we use one client per terminal session and the attach flow is
 * strictly serial.
 *
 * Events:
 *   'output'  (channel, bytes)   — live PTY output (FrameOutput)
 *   'history' (channel, bytes)   — ring-buffer dump on attach (FrameHistory)
 *   'ended'   (channel, reason)  — session ended (FrameEnded)
 *   'state'   (BrokerState)      — unsolicited STATE (after watch())
 *   'notice'  (channel, code)    — INPUT dropped (code "draining")
 *   'error'   (Error)            — socket-level error
 *   'close'   ()                 — socket closed
 */
/** TLS to a broker behind the gateway's SNI listener (Windows, D257); the gateway requires the app's client cert. */
export interface BrokerTlsOptions { servername: string; ca: string; cert: string; key: string }

/** A broker's TCP listener (Windows, remote). `token` is sent as the AUTH first frame; with `tls`, reached through the gateway. */
export interface BrokerTcpEndpoint { host: string; port: number; token?: string; tls?: BrokerTlsOptions }

/** Opens the transport for a unix path or TCP endpoint. TLS sockets signal readiness with 'secureConnect'. */
export function openBrokerSocket(endpoint: string | BrokerTcpEndpoint): { socket: net.Socket; readyEvent: 'connect' | 'secureConnect' } {
  if (typeof endpoint === 'string') return { socket: net.createConnection(endpoint), readyEvent: 'connect' };
  if (!endpoint.tls) return { socket: net.createConnection(endpoint.port, endpoint.host), readyEvent: 'connect' };
  const socket = tls.connect({
    host: endpoint.host,
    port: endpoint.port,
    servername: endpoint.tls.servername,
    ca: endpoint.tls.ca,
    cert: endpoint.tls.cert,
    key: endpoint.tls.key,
    minVersion: 'TLSv1.2'
  });
  return { socket, readyEvent: 'secureConnect' };
}

export class BrokerClient extends EventEmitter {
  private socket: Duplex;
  private readyEvent: 'connect' | 'secureConnect' = 'connect';
  private reader = new FrameReader();
  private connected = false;
  // One outstanding waiter per response-frame type. Resolves when the
  // matching frame arrives. Reset to null on resolve so the next RPC
  // can take it.
  private waiters: Partial<Record<FrameType, { resolve: (payload: Buffer) => void; reject: (err: Error) => void }>> = {};

  constructor(endpoint: string | BrokerTcpEndpoint | Duplex) {
    super();
    // A string is a unix-socket path (Linux/macOS). An {host,port} object
    // is a loopback TCP endpoint (Windows), where the broker can't be
    // reached over an AF_UNIX socket living inside Docker's Linux VM. A
    // Duplex is an already-open transport (a remote host's /attach socket).
    if (endpoint instanceof Duplex) {
      this.socket = endpoint;
      this.connected = true;
      // A generic Duplex may not close itself when the peer ends (ws streams don't).
      endpoint.on('end', () => endpoint.destroy());
    } else {
      const opened = openBrokerSocket(endpoint);
      this.socket = opened.socket;
      this.readyEvent = opened.readyEvent;
      // Queued until connect (or the TLS handshake); the broker must see AUTH before any other frame.
      if (typeof endpoint !== 'string' && endpoint.token) {
        this.socket.write(encodeJSONFrame(FrameType.AUTH, { token: endpoint.token }));
      }
    }
    this.socket.on('data', (chunk: Buffer) => this.onData(chunk));
    // Re-emit socket errors on the BrokerClient EventEmitter — but ONLY
    // when a consumer has actually attached an 'error' listener. Without
    // the guard, an error firing before any consumer subscribes (e.g.,
    // ENOENT on a missing broker socket, which happens immediately after
    // `new BrokerClient()` and before `client.ready()` finishes wiring
    // its own socket-level listener) hits `EventEmitter.emit('error')`
    // with zero listeners → Node throws synchronously inside the libuv
    // I/O callback → uncaughtException kills the awaiting handler's
    // tick → renderer's invoke fails with "reply was never sent" and
    // never sees the rejection we tried to throw. The pre-ready path
    // doesn't need the re-emit anyway: `ready()` attaches its own
    // `socket.once('error', …)` and rejects the connect promise
    // directly. The re-emit is only useful for errors after ready()
    // resolves, when brokerPtyStream has attached its own 'error'
    // listener on this BrokerClient.
    this.socket.on('error', (err) => {
      if (this.listenerCount('error') > 0) this.emit('error', err);
    });
    this.socket.on('close', () => {
      this.connected = false;
      const pending = Object.values(this.waiters);
      this.waiters = {};
      for (const w of pending) w?.reject(new Error('broker: connection closed'));
      this.emit('close');
    });
  }

  async ready(): Promise<void> {
    if (this.connected) return;
    await new Promise<void>((resolve, reject) => {
      const onConnect = (): void => {
        this.socket.off('error', onError);
        this.connected = true;
        resolve();
      };
      const onError = (err: Error): void => {
        this.socket.off(this.readyEvent, onConnect);
        reject(err);
      };
      this.socket.once(this.readyEvent, onConnect);
      this.socket.once('error', onError);
    });
  }

  private onData(chunk: Buffer): void {
    this.reader.push(chunk);
    try {
      for (const frame of this.reader.consume()) {
        this.dispatch(frame.type, frame.payload);
      }
    } catch (err) {
      // Same guard as the socket-error re-emit: don't throw via the
      // unhandled-error path if no consumer is listening. `socket.destroy()`
      // below triggers 'close' which consumers always observe via the
      // brokerPtyStream wiring, so dropping the error event is recoverable.
      if (this.listenerCount('error') > 0) this.emit('error', err as Error);
      this.socket.destroy();
    }
  }

  private dispatch(type: FrameType, payload: Buffer): void {
    switch (type) {
      case FrameType.OUTPUT: {
        const { channel, body } = decodeChannelData(payload);
        this.emit('output', channel, body);
        return;
      }
      case FrameType.HISTORY: {
        const { channel, body } = decodeChannelData(payload);
        this.emit('history', channel, body);
        return;
      }
      case FrameType.ENDED: {
        const obj = JSON.parse(payload.toString('utf8')) as { channel: number; reason: string };
        this.emit('ended', obj.channel, obj.reason);
        return;
      }
      case FrameType.NOTICE: {
        const n = parseNotice(payload.toString('utf8'));
        if (n) this.emit('notice', n.channel, n.code);
        return;
      }
      case FrameType.STATE: {
        const waiter = this.waiters[FrameType.STATE];
        if (waiter) {
          this.waiters[FrameType.STATE] = undefined;
          waiter.resolve(payload);
          return;
        }
        const st = parseBrokerState(payload.toString('utf8'));
        if (st) this.emit('state', st);
        return;
      }
      default: {
        // Response frames satisfy their waiter, if any.
        const waiter = this.waiters[type];
        if (waiter) {
          this.waiters[type] = undefined;
          waiter.resolve(payload);
          return;
        }
        // Unknown / unsolicited — log and drop. Robust forward-compat.
        // eslint-disable-next-line no-console
        console.warn('broker: unsolicited frame type', type);
      }
    }
  }

  private rpc(
    request: { type: FrameType; payload: Buffer },
    responseType: FrameType
  ): Promise<Buffer> {
    if (this.waiters[responseType]) {
      return Promise.reject(new Error(`broker: ${FrameType[responseType]} already in flight`));
    }
    if (this.socket.destroyed) return Promise.reject(new Error('broker: connection closed'));
    return new Promise<Buffer>((resolve, reject) => {
      // Why 30s and not 10s: the host-side flow does ATTACH → CREATE (if
      // missing) → ATTACH on the same connection. CREATE inside the
      // broker spawns the `claude` binary via pty.StartWithSize, and the
      // first claude spawn after a workspace pause/resume cycle (or
      // anywhere the broker's session map is empty) routinely takes
      // 15–25s — auth checks, MCP server warm-up, sometimes a network
      // call. A 10s timeout fires before that finishes; the broker
      // eventually sends the response but the waiter is gone, producing
      // both "ATTACHED timed out" (host) and "unsolicited frame type 4"
      // (host, when the late response lands). 30s covers the observed
      // worst case with margin without making honestly-stuck sessions
      // hang the UI indefinitely.
      const timer = setTimeout(() => {
        this.waiters[responseType] = undefined;
        reject(new Error(`broker: ${FrameType[responseType]} timed out`));
      }, RPC_TIMEOUT_MS);
      this.waiters[responseType] = {
        resolve: (payload: Buffer): void => {
          clearTimeout(timer);
          resolve(payload);
        },
        reject: (err: Error): void => {
          clearTimeout(timer);
          reject(err);
        }
      };
      this.socket.write(encodeFrame(request.type, request.payload), (err) => {
        if (err) {
          clearTimeout(timer);
          this.waiters[responseType] = undefined;
          reject(err);
        }
      });
    });
  }

  /**
   * Spawn a new claude PTY in the broker. `args`, when provided, are
   * appended to the broker's claude exec — the host uses this to resume a
   * prior session (`['--resume', '<claude-uuid>']`). Omitted for ordinary
   * new sessions, in which case the field is left off the wire entirely
   * (matching the broker's `omitempty`).
   */
  async createSession(
    id: string,
    cols: number,
    rows: number,
    args?: string[],
    opts: { headless?: boolean; script?: BrokerScriptSpec; shell?: boolean } = {}
  ): Promise<CreateResponse> {
    const body = {
      id,
      cols,
      rows,
      ...(args && args.length > 0 ? { args } : {}),
      ...(opts.headless ? { headless: true } : {}),
      ...(opts.script ? { script: opts.script } : {}),
      ...(opts.shell ? { shell: true } : {})
    };
    const payload = await this.rpc(
      { type: FrameType.CREATE, payload: Buffer.from(JSON.stringify(body), 'utf8') },
      FrameType.CREATED
    );
    return JSON.parse(payload.toString('utf8')) as CreateResponse;
  }

  async attachSession(id: string, channel: number): Promise<AttachResponse> {
    const payload = await this.rpc(
      { type: FrameType.ATTACH, payload: Buffer.from(JSON.stringify({ id, channel }), 'utf8') },
      FrameType.ATTACHED
    );
    return JSON.parse(payload.toString('utf8')) as AttachResponse;
  }

  async detachChannel(channel: number): Promise<void> {
    await this.rpc(
      { type: FrameType.DETACH, payload: Buffer.from(JSON.stringify({ channel }), 'utf8') },
      FrameType.DETACHED
    );
  }

  async closeChannel(channel: number): Promise<ChannelResponse> {
    const payload = await this.rpc(
      { type: FrameType.CLOSE, payload: Buffer.from(JSON.stringify({ channel }), 'utf8') },
      FrameType.CLOSED
    );
    return JSON.parse(payload.toString('utf8')) as ChannelResponse;
  }

  async listSessions(): Promise<SessionInfo[]> {
    const payload = await this.rpc(
      { type: FrameType.LIST, payload: Buffer.alloc(0) },
      FrameType.SESSIONS
    );
    const obj = JSON.parse(payload.toString('utf8')) as { sessions: SessionInfo[] };
    return obj.sessions;
  }

  async scriptResult(id: string, release: boolean): Promise<BrokerScriptResult> {
    const payload = await this.rpc(
      { type: FrameType.RESULT, payload: Buffer.from(JSON.stringify({ id, ...(release ? { release: true } : {}) }), 'utf8') },
      FrameType.RESULTED
    );
    return parseScriptResult(payload.toString('utf8'));
  }

  async status(): Promise<BrokerState | null> {
    const payload = await this.rpc({ type: FrameType.STATUS, payload: Buffer.from('{}') }, FrameType.STATE);
    return parseBrokerState(payload.toString('utf8'));
  }

  /** STATE now and on every change, as 'state' events, until the connection closes. */
  watch(): void {
    if (!this.socket.destroyed) this.socket.write(encodeFrame(FrameType.WATCH, Buffer.from('{}')));
  }

  /**
   * Open a TCP connection to 127.0.0.1:<port> inside the container (or, with
   * `target`, to the policy-checked `target.host` — needs FEATURE_DIAL_HOST), bound
   * to `channel`. After a successful dial the byte relay reuses INPUT
   * (host→conn) and OUTPUT (conn→host) on the same channel — so wrap the
   * channel in `brokerPtyStream` exactly as a PTY session is wrapped.
   */
  async dial(channel: number, port: number, target?: DialTarget): Promise<DialResponse> {
    const body = target ? { channel, port, host: target.host, allow: target.allow, deny: target.deny } : { channel, port };
    const payload = await this.rpc(
      { type: FrameType.DIAL, payload: Buffer.from(JSON.stringify(body), 'utf8') },
      FrameType.DIALED
    );
    return JSON.parse(payload.toString('utf8')) as DialResponse;
  }

  /** Listening TCP ports detected inside the container (LISTEN sockets),
   *  with best-effort owning pid/cmdline. */
  async listPorts(): Promise<BrokerPortInfo[]> {
    const payload = await this.rpc(
      { type: FrameType.LISTPORTS, payload: Buffer.alloc(0) },
      FrameType.PORTS
    );
    const obj = JSON.parse(payload.toString('utf8')) as { ports: BrokerPortInfo[] };
    return obj.ports;
  }

  /** Terminate the process listening on a container port. The broker
   *  resolves port→pid itself at kill time (TERM, 2s grace, then KILL).
   *  On an old broker without KILLPORT the rpc times out and this rejects —
   *  callers surface that as { ok:false }. */
  async killPort(port: number): Promise<{ ok: boolean; error?: string }> {
    const payload = await this.rpc(
      { type: FrameType.KILLPORT, payload: Buffer.from(JSON.stringify({ port }), 'utf8') },
      FrameType.KILLED
    );
    return JSON.parse(payload.toString('utf8')) as { ok: boolean; error?: string };
  }

  /** One write per frame: a remote host refuses a WebSocket message that ends mid-frame. */
  sendInput(channel: number, data: Buffer): void {
    for (let at = 0; at < data.length; at += MAX_INPUT_CHUNK) {
      this.socket.write(encodeFrame(FrameType.INPUT, encodeChannelData(channel, data.subarray(at, at + MAX_INPUT_CHUNK))));
    }
  }

  sendResize(channel: number, cols: number, rows: number): void {
    this.socket.write(encodeFrame(FrameType.RESIZE, encodeResize(channel, cols, rows)));
  }

  close(): void {
    this.socket.end();
    this.socket.destroy();
  }
}

/**
 * brokerPty is the host-side adapter that turns a BrokerClient
 * attached on a given channel into a Duplex stream — matching the
 * shape the IPC layer already expects from docker.ts's PtyHandle.
 *
 * `data` events emit OUTPUT and HISTORY bytes. ENDED on the channel
 * triggers an 'end' event. Host-side `write()` sends INPUT frames.
 */
export function brokerPtyStream(client: BrokerClient, channel: number): Duplex {
  const stream = new Duplex({
    write(chunk: Buffer | string, _enc, cb) {
      try {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        client.sendInput(channel, buf);
        cb();
      } catch (err) {
        cb(err as Error);
      }
    },
    read() {
      /* push-driven from broker callbacks */
    }
  });

  // A push after EOF destroys the stream before 'end' fires.
  let ended = false;
  const onOutput = (ch: number, body: Buffer): void => {
    if (ch === channel && !ended) stream.push(body);
  };
  const onHistory = (ch: number, body: Buffer): void => {
    if (ch === channel && !ended) stream.push(body);
  };
  const onEnded = (ch: number): void => {
    if (ch !== channel) return;
    ended = true;
    stream.push(null);
  };
  const onError = (err: Error): void => {
    stream.destroy(err);
  };
  const onClose = (): void => {
    ended = true;
    stream.push(null);
  };

  client.on('output', onOutput);
  client.on('history', onHistory);
  client.on('ended', onEnded);
  client.on('error', onError);
  client.on('close', onClose);

  stream.on('close', () => {
    client.off('output', onOutput);
    client.off('history', onHistory);
    client.off('ended', onEnded);
    client.off('error', onError);
    client.off('close', onClose);
  });

  return stream;
}
