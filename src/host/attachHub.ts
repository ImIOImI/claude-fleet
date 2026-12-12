// /attach: many viewers, one broker writer per session. The host terminates
// every viewer frame, checks its tier, and relays through a single upstream
// attachment per session, fanning OUTPUT out and replaying recent output to
// newcomers as HISTORY.
import { randomUUID } from 'node:crypto';
import {
  FrameType,
  MAX_FRAME_PAYLOAD,
  decodeChannelData,
  encodeChannelData,
  encodeFrame,
  encodeJSONFrame
} from '../main/broker.js';
import { tierAtLeast, type Tier } from '../main/identity/grants.js';
import type { Identity } from '../main/identity/types.js';
import { DEFAULT_PORT } from './config.js';
import { portKillRefusal, type BrokerOps, type Upstream } from './brokerOps.js';
import type { Logger } from './log.js';
import { CLIENT_FRAME_TIER, RESPONSE_OF, V4_UUID_RE, decodeResize, hostCreateArgs, validSessionId } from './frameGate.js';
import { claudeCreateArgs } from '../main/claudeArgs.js';
import { ownerOfIdentity, type OwnerClaim } from './sessionOwners.js';
import { withAttribution } from './attribution.js';

/** Matches the broker's per-session ring. */
export const REPLAY_BYTES = 64 * 1024;
/** Frames received but not yet handled; past this the viewer is closed with 1008. */
export const MAX_PENDING_FRAMES = 256;
/** Payload bytes received but not yet handled; past this the viewer is closed with 1008. */
export const MAX_PENDING_BYTES = 8 << 20;
/** Per-viewer token bucket for every frame but INPUT and RESIZE (each may open a broker connection). */
export const CONTROL_BURST = 20;
export const CONTROL_PER_SEC = 10;
/** One drain NOTICE per viewer channel per interval (D147). */
export const HUB_NOTICE_MS = 5_000;
export const DRAINING_CREATE_ERROR = 'draining: the workspace is restarting';
export const OWNER_REFUSED_ERROR = 'could not record the session owner';
/** A restart of the same id this soon after a successful one is answered as replayed. */
export const RESTART_REPLAY_MS = 2_000;
export const AUTOMATION_RESTART_ERROR = "forbidden: automation sessions can't be restarted";

export type RestartRefusal = 'draining' | 'gone' | 'headless' | 'no-conversation' | 'published' | 'unavailable' | 'failed';

export class RestartError extends Error {
  constructor(
    readonly code: RestartRefusal,
    message: string
  ) {
    super(message);
    this.name = 'RestartError';
  }
}

export interface RestartResult {
  ok: true;
  replayed: boolean;
  fresh: boolean;
}

export interface AttachHubOptions {
  /** fleet-host's own port, which KILLPORT must never reach. */
  hostPort?: number;
  log?: Logger;
  now?: () => number;
  controlBurst?: number;
  controlPerSec?: number;
  /** Extends a gated CREATE's args (the MCP config). */
  createArgs?: (args: string[]) => string[];
  /** Writes a CREATE's owner row before the broker starts claude (D116); throwing refuses the CREATE. False: the row already existed. */
  recordOwner?: (c: OwnerClaim) => Promise<boolean>;
  /** Removes the row recordOwner wrote when the broker then refuses the CREATE. */
  releaseOwner?: (c: OwnerClaim) => Promise<void>;
  /** Whether a viewer-named claude id already has an owner row or a sessions row on this host, or is a published session. */
  pinState?: (sessionId: string) => Promise<PinState>;
  /** The workspace pod is draining (DrainGate): INPUT and CREATE are refused here. */
  draining?: () => boolean;
  /** broker session id → the claude session of its newest owner row in the hosted workspace; absent without db. */
  latestSessionOf?: (brokerSessionIds: readonly string[]) => Promise<Map<string, string>>;
  /** The broker's last STATE marks the session headless (automation fresh and script steps). */
  headless?: (id: string) => boolean;
}

export interface PinState {
  owned: boolean;
  published: boolean;
  /** A sessions row exists for it in the hosted workspace. */
  known: boolean;
}

export interface Principal {
  identity: Identity;
  tier: Tier;
}

export interface ViewerSink {
  send(frame: Buffer): void;
  close(code: number, reason: string): void;
}

export const ownerKey = (i: Identity): string => `${i.provider}:${i.id}`;

/** Earliest replay position that can't be mid escape sequence or mid codepoint (mirrors ring.go trimToSafeStart). */
export function trimToSafeStart(b: Buffer): Buffer {
  if (b.length === 0) return b;
  const esc = b.indexOf(0x1b);
  const nl = b.indexOf(0x0a);
  if (esc < 0 && nl < 0) {
    let i = 0;
    while (i < b.length && (b[i] & 0xc0) === 0x80) i++;
    return b.subarray(i);
  }
  if (esc < 0) return b.subarray(nl + 1);
  if (nl < 0) return b.subarray(esc);
  return esc < nl + 1 ? b.subarray(esc) : b.subarray(nl + 1);
}

export class ReplayBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  private wrapped = false;
  constructor(private readonly cap: number) {}

  append(b: Buffer): void {
    this.chunks.push(b);
    this.size += b.length;
    while (this.size > this.cap) {
      const head = this.chunks[0];
      const excess = this.size - this.cap;
      this.wrapped = true;
      if (head.length <= excess) {
        this.chunks.shift();
        this.size -= head.length;
      } else {
        this.chunks[0] = head.subarray(excess);
        this.size -= excess;
      }
    }
  }

  snapshot(): Buffer {
    const all = Buffer.concat(this.chunks);
    return this.wrapped ? trimToSafeStart(all) : all;
  }
}

type JoinResult = { ok: true } | { ok: false; error: string };

class SessionTap {
  private readonly viewers = new Map<Viewer, number>();
  private readonly replay = new ReplayBuffer(REPLAY_BYTES);
  private upstream: Upstream | null = null;
  private opening: Promise<JoinResult> | null = null;
  ended = false;
  /** The last size a viewer set; a restart CREATEs at it. */
  size: { cols: number; rows: number } | null = null;
  /** A restart retired it; a join that was still opening must re-attach to the new session. */
  restarted = false;

  constructor(
    readonly id: string,
    private readonly ops: BrokerOps,
    private readonly onRetire: (tap: SessionTap) => void,
    private readonly onExit: (id: string) => void
  ) {}

  async join(v: Viewer, channel: number): Promise<JoinResult> {
    if (!this.upstream && !this.ended) {
      this.opening ??= this.open();
      const r = await this.opening;
      if (this.restarted) return { ok: false, error: 'restarted' };
      if (!r.ok) {
        this.opening = null;
        if (this.viewers.size === 0) this.onRetire(this);
        return r;
      }
    }
    // retireForRestart's shutdown alone detaches; the caller re-attaches to the new session.
    if (this.restarted) return { ok: false, error: 'restarted' };
    this.viewers.set(v, channel);
    return { ok: true };
  }

  private async open(): Promise<JoinResult> {
    const r = await this.ops.attach(this.id, {
      onHistory: (b) => this.fanOut(FrameType.HISTORY, b),
      onOutput: (b) => this.fanOut(FrameType.OUTPUT, b),
      onEnded: () => this.end('exit'),
      onGone: () => this.end('broker-gone'),
      onNotice: (code) => {
        // Viewers already got ENDED restarted; nothing may follow it while the detach lands.
        if (this.restarted) return;
        for (const [v, ch] of this.viewers) v.deliverNotice(ch, code);
      }
    });
    if (!r.ok) return r;
    this.upstream = r.upstream;
    return { ok: true };
  }

  private fanOut(type: FrameType.OUTPUT | FrameType.HISTORY, body: Buffer): void {
    if (this.restarted) return;
    this.replay.append(body);
    for (const [v, ch] of this.viewers) v.deliver(type, ch, body);
  }

  private end(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.upstream = null;
    this.onRetire(this);
    if (reason === 'exit') this.onExit(this.id);
    // Viewers already got ENDED restarted; a second end would replace it.
    if (this.restarted) return;
    for (const [v, ch] of this.viewers) v.deliverEnded(ch, reason);
  }

  history(): Buffer {
    return this.replay.snapshot();
  }

  input(d: Buffer): void {
    this.upstream?.input(d);
  }

  resize(cols: number, rows: number): void {
    this.size = { cols, rows };
    this.upstream?.resize(cols, rows);
  }

  async closeSession(): Promise<void> {
    const up = this.upstream;
    if (up) await up.closeSession();
    this.end('closed');
  }

  /** Drop the upstream without killing the session (SIGTERM). */
  async shutdown(): Promise<void> {
    const up = this.upstream;
    this.upstream = null;
    this.onRetire(this);
    if (up) await up.detach();
  }

  /** Retire for a restart, letting an in-flight open land first so its upstream is detached before the CLOSE. */
  async retireForRestart(): Promise<void> {
    this.restarted = true;
    this.onRetire(this);
    await this.opening?.catch(() => undefined);
    await this.shutdown();
  }

  async leave(v: Viewer): Promise<void> {
    if (!this.viewers.delete(v) || this.viewers.size > 0 || this.restarted) return;
    const up = this.upstream;
    this.upstream = null;
    this.onRetire(this);
    if (up) await up.detach();
  }
}

export class AttachHub {
  private readonly taps = new Map<string, SessionTap>();
  /** Broker session id → ownerKey of the person who CREATEd it (in memory; PTYs die with the container). */
  readonly owners = new Map<string, string>();
  private readonly ownerSeq = new Map<string, number>();
  private seq = 0;
  readonly hostPort: number;
  readonly log: Logger | undefined;
  readonly now: () => number;
  readonly controlBurst: number;
  readonly controlPerSec: number;
  readonly createArgs: (args: string[]) => string[];
  readonly recordOwner: ((c: OwnerClaim) => Promise<boolean>) | undefined;
  readonly releaseOwner: ((c: OwnerClaim) => Promise<void>) | undefined;
  readonly pinState: ((sessionId: string) => Promise<PinState>) | undefined;
  readonly draining: () => boolean;
  readonly latestSessionOf: ((ids: readonly string[]) => Promise<Map<string, string>>) | undefined;
  readonly headless: (id: string) => boolean;
  private readonly restarts = new Map<string, Promise<RestartResult>>();
  private readonly recentRestarts = new Map<string, { at: number; fresh: boolean }>();
  private readonly openViewers = new Set<Viewer>();

  constructor(
    readonly ops: BrokerOps,
    opts: AttachHubOptions = {}
  ) {
    this.hostPort = opts.hostPort ?? DEFAULT_PORT;
    this.log = opts.log;
    this.now = opts.now ?? Date.now;
    this.controlBurst = opts.controlBurst ?? CONTROL_BURST;
    this.controlPerSec = opts.controlPerSec ?? CONTROL_PER_SEC;
    this.createArgs = opts.createArgs ?? ((a) => a);
    this.recordOwner = opts.recordOwner;
    this.releaseOwner = opts.releaseOwner;
    this.pinState = opts.pinState;
    this.draining = opts.draining ?? (() => false);
    this.latestSessionOf = opts.latestSessionOf;
    this.headless = opts.headless ?? (() => false);
  }

  setOwner(id: string, key: string): void {
    this.owners.set(id, key);
    this.ownerSeq.set(id, ++this.seq);
  }

  dropOwner(id: string): void {
    this.owners.delete(id);
    this.ownerSeq.delete(id);
  }

  /** Take before listing the broker; pruneOwners then spares owners set after it. */
  ownerMark(): number {
    return this.seq;
  }

  pruneOwners(live: ReadonlySet<string>, mark: number): void {
    for (const [id, seq] of this.ownerSeq) if (seq <= mark && !live.has(id)) this.dropOwner(id);
  }

  tap(id: string): SessionTap {
    let t = this.taps.get(id);
    if (!t) {
      t = new SessionTap(
        id,
        this.ops,
        (gone) => {
          if (this.taps.get(gone.id) === gone) this.taps.delete(gone.id);
        },
        (exited) => this.dropOwner(exited)
      );
      this.taps.set(id, t);
    }
    return t;
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.taps.values()].map((t) => t.shutdown()));
  }

  get liveTaps(): number {
    return this.taps.size;
  }

  viewer(principal: Principal, sink: ViewerSink): Viewer {
    const v = new Viewer(this, principal, sink);
    this.openViewers.add(v);
    return v;
  }

  forgetViewer(v: Viewer): void {
    this.openViewers.delete(v);
  }

  get viewerCount(): number {
    return this.openViewers.size;
  }

  /** Only the verified principal names the owner; nothing in the frame does. */
  ownerClaim(principal: Principal, brokerSessionId: string, sessionId: string): OwnerClaim | null {
    try {
      return { brokerSessionId, sessionId, owner: ownerOfIdentity(principal.identity), startedAt: this.now() };
    } catch (err) {
      this.log?.log('error', 'session owner unusable', { id: brokerSessionId, error: err });
      return null;
    }
  }

  /** The CREATE a viewer frame and a restart share: owner row first, then the broker. */
  async createSession(
    principal: Principal,
    id: string,
    c: { args: string[]; sessionId: string },
    cols: number,
    rows: number,
    o: { record?: boolean } = {}
  ): Promise<{ ok: boolean; error?: string }> {
    const claim = this.ownerClaim(principal, id, c.sessionId);
    if (!claim) return { ok: false, error: OWNER_REFUSED_ERROR };
    let recorded = false;
    try {
      recorded = (o.record ?? true) ? ((await this.recordOwner?.(claim)) ?? false) : false;
    } catch (err) {
      this.log?.log('error', 'session owner not recorded', { id, error: err });
      return { ok: false, error: OWNER_REFUSED_ERROR };
    }
    const args = this.createArgs(withAttribution(c.args, claim.owner));
    // The owner lookups await: a drain may have started since the first check.
    const r = this.draining() ? { ok: false, error: DRAINING_CREATE_ERROR } : await this.ops.create(id, cols, rows, args);
    if (r.ok) this.setOwner(id, ownerKey(principal.identity));
    else if (recorded) {
      await this.releaseOwner?.(claim).catch((err: Error) => this.log?.log('warn', 'session owner release failed', { id, error: err.message }));
    }
    return r;
  }

  /** Resolves once an in-flight restart of `id` settles, so an ATTACH or CREATE lands on the new session. */
  restartSettled(id: string): Promise<void> {
    return this.restarts.get(id)?.then(
      () => undefined,
      () => undefined
    ) ?? Promise.resolve();
  }

  /** Close the broker session `id` (live or dead) and CREATE it again under the same id. */
  async restart(id: string, principal: Principal, opts: { fresh?: boolean } = {}): Promise<RestartResult> {
    const inflight = this.restarts.get(id);
    if (inflight) return { ...(await inflight), replayed: true };
    const t = this.now();
    for (const [k, r] of this.recentRestarts) if (t - r.at >= RESTART_REPLAY_MS) this.recentRestarts.delete(k);
    const recent = this.recentRestarts.get(id);
    if (recent) return { ok: true, replayed: true, fresh: recent.fresh };
    const p = this.runRestart(id, principal, opts.fresh === true);
    this.restarts.set(id, p);
    try {
      const r = await p;
      this.recentRestarts.set(id, { at: this.now(), fresh: r.fresh });
      return r;
    } finally {
      this.restarts.delete(id);
    }
  }

  private async runRestart(id: string, principal: Principal, fresh: boolean): Promise<RestartResult> {
    if (this.draining()) throw new RestartError('draining', DRAINING_CREATE_ERROR);
    if (!(await this.ops.list()).some((s) => s.id === id)) throw new RestartError('gone', 'no such session');
    if (id.startsWith('auto-') || this.headless(id)) throw new RestartError('headless', AUTOMATION_RESTART_ERROR);
    const sessionId = fresh ? randomUUID() : await this.conversationOf(id);
    // Last refusal point that leaves viewers attached.
    if (this.draining()) throw new RestartError('draining', DRAINING_CREATE_ERROR);
    const dropped = [...this.openViewers].flatMap((v) => v.dropSession(id).map((d) => ({ v, ...d })));
    const live = this.taps.get(id);
    const size = live?.size ?? dropped.find((d) => d.tap.size)?.tap.size ?? { cols: 80, rows: 24 };
    for (const d of dropped) d.v.deliverEnded(d.channel, 'restarted');
    // The broker refuses another connection's CLOSE while the tap holds the session.
    await live?.retireForRestart();
    const mark = this.ownerMark();
    const closed = await this.ops.close(id).catch((err: Error) => ({ ok: false, error: err.message }));
    if (!closed.ok) throw new RestartError('failed', `restart failed: ${closed.error ?? 'close failed'}`);
    const args = fresh ? claudeCreateArgs(undefined, sessionId) : claudeCreateArgs(sessionId);
    const r = await this.createSession(principal, id, { args, sessionId }, size.cols, size.rows);
    if (!r.ok) {
      // A CREATE that slipped in after the CLOSE owns the id now.
      if ((this.ownerSeq.get(id) ?? 0) <= mark) this.dropOwner(id);
      if (r.error === DRAINING_CREATE_ERROR) throw new RestartError('draining', DRAINING_CREATE_ERROR);
      throw new RestartError('failed', `restart failed: ${r.error ?? 'create failed'}`);
    }
    this.log?.log('info', 'session restarted', { id, sessionId, fresh, by: principal.identity.login });
    return { ok: true, replayed: false, fresh };
  }

  /** The newest owner row's claude id; never one the desktop names. */
  private async conversationOf(id: string): Promise<string> {
    if (!this.latestSessionOf) throw new RestartError('unavailable', 'sessions unavailable');
    let sessionId: string | undefined;
    let published = false;
    try {
      sessionId = (await this.latestSessionOf([id])).get(id);
      if (sessionId) published = (await this.pinState?.(sessionId))?.published ?? false;
    } catch (err) {
      this.log?.log('error', 'session lookup failed', { id, error: err });
      throw new RestartError('unavailable', 'sessions unavailable');
    }
    if (!sessionId) throw new RestartError('no-conversation', 'no-conversation');
    if (published) throw new RestartError('published', 'forbidden: published session');
    return sessionId;
  }
}

type Json = Record<string, unknown>;

class PartialFrame extends Error {}

/** Splits one WebSocket message into frames. A message may not end mid-frame, so reassembly never copies across messages. */
function* wholeFrames(msg: Buffer): IterableIterator<{ type: FrameType; payload: Buffer }> {
  let at = 0;
  while (at < msg.length) {
    if (msg.length - at < 4) throw new PartialFrame();
    const totalLen = msg.readUInt32BE(at);
    if (totalLen === 0 || totalLen - 1 > MAX_FRAME_PAYLOAD) throw new Error('bad frame length');
    if (msg.length - at < 4 + totalLen) throw new PartialFrame();
    yield { type: msg[at + 4] as FrameType, payload: Buffer.from(msg.subarray(at + 5, at + 4 + totalLen)) };
    at += 4 + totalLen;
  }
}

function parseJson(payload: Buffer): Json | null {
  try {
    const v: unknown = JSON.parse(payload.toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
  } catch {
    return null;
  }
}

const isChannel = (c: unknown): c is number => typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= 0xffffffff;
const dim = (n: unknown, d: number): number => (typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 1000 ? n : d);
const clampDim = (n: number): number => Math.min(1000, Math.max(1, n));
const UNMETERED = new Set([FrameType.INPUT, FrameType.RESIZE]);

export class Viewer {
  private readonly channels = new Map<number, SessionTap>();
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private pending = 0;
  private pendingBytes = 0;
  private tokens: number;
  private refilledAt: number;
  private readonly noticedAt = new Map<number, number>();
  /** Frames refused for insufficient tier. */
  denied = 0;

  constructor(
    private readonly hub: AttachHub,
    public principal: Principal,
    private readonly sink: ViewerSink
  ) {
    this.tokens = hub.controlBurst;
    this.refilledAt = hub.now();
  }

  private takeControlToken(): boolean {
    const t = this.hub.now();
    this.tokens = Math.min(this.hub.controlBurst, this.tokens + ((t - this.refilledAt) / 1000) * this.hub.controlPerSec);
    this.refilledAt = t;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** One binary WebSocket message: whole frames only. */
  receive(msg: Buffer): Promise<void> {
    if (this.closed) return this.queue;
    try {
      for (const f of wholeFrames(msg)) {
        if (++this.pending > MAX_PENDING_FRAMES) {
          this.fail(1008, 'too many pending frames');
          break;
        }
        const size = f.payload.length;
        this.pendingBytes += size;
        if (this.pendingBytes > MAX_PENDING_BYTES) {
          this.fail(1008, 'too many pending bytes');
          break;
        }
        this.queue = this.queue
          .then(() => (this.closed ? undefined : this.safeHandle(f.type, f.payload)))
          .finally(() => {
            this.pending--;
            this.pendingBytes -= size;
          });
      }
    } catch (err) {
      this.fail(1002, err instanceof PartialFrame ? 'partial frame' : 'malformed frame');
    }
    return this.queue;
  }

  deliver(type: FrameType.OUTPUT | FrameType.HISTORY, channel: number, body: Buffer): void {
    if (!this.closed) this.sink.send(encodeFrame(type, encodeChannelData(channel, body)));
  }

  deliverEnded(channel: number, reason: string): void {
    if (!this.closed) this.sink.send(encodeJSONFrame(FrameType.ENDED, { channel, reason }));
  }

  deliverNotice(channel: number, code: string): void {
    if (!this.closed) this.sink.send(encodeJSONFrame(FrameType.NOTICE, { channel, code }));
  }

  /** Forget every channel on session `id` without leaving its tap; the hub retires the tap itself. */
  dropSession(id: string): Array<{ channel: number; tap: SessionTap }> {
    const out: Array<{ channel: number; tap: SessionTap }> = [];
    for (const [channel, tap] of this.channels) {
      if (tap.id !== id) continue;
      this.channels.delete(channel);
      this.noticedAt.delete(channel);
      out.push({ channel, tap });
    }
    return out;
  }

  private refuseInput(channel: number): void {
    // Attached channels only: INPUT is unmetered, so arbitrary channel numbers must not grow the map.
    if (!this.channels.has(channel)) return;
    const t = this.hub.now();
    const last = this.noticedAt.get(channel);
    if (last !== undefined && t - last < HUB_NOTICE_MS) return;
    this.noticedAt.set(channel, t);
    this.deliverNotice(channel, 'draining');
  }

  private reply(type: FrameType, body: unknown): void {
    if (!this.closed) this.sink.send(encodeJSONFrame(type, body));
  }

  private fail(code: number, reason: string): void {
    void this.dispose();
    this.sink.close(code, reason);
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.hub.forgetViewer(this);
    const taps = [...this.channels.values()];
    this.channels.clear();
    await Promise.all(taps.map((t) => t.leave(this)));
  }

  private deny(type: FrameType, payload: Buffer, need: Tier): void {
    this.denied++;
    const resp = RESPONSE_OF.get(type);
    if (resp === undefined) return;
    const req = parseJson(payload) ?? {};
    this.reply(resp, { id: req.id, channel: req.channel, ok: false, error: `forbidden: needs ${need}` });
  }

  private async safeHandle(type: FrameType, payload: Buffer): Promise<void> {
    try {
      await this.handle(type, payload);
    } catch (err) {
      this.hub.log?.log('error', 'attach frame failed', { type, error: err });
      const resp = RESPONSE_OF.get(type);
      if (resp !== undefined) this.reply(resp, { ok: false, error: 'broker request failed' });
    }
  }

  private async handle(type: FrameType, payload: Buffer): Promise<void> {
    const need = CLIENT_FRAME_TIER.get(type);
    if (need === undefined) return this.fail(1008, `frame type ${type} not accepted`);
    if (!tierAtLeast(this.principal.tier, need)) return this.deny(type, payload, need);
    if (!UNMETERED.has(type) && !this.takeControlToken()) {
      const resp = RESPONSE_OF.get(type);
      const req = parseJson(payload) ?? {};
      if (resp !== undefined) this.reply(resp, { id: req.id, channel: req.channel, ok: false, error: 'rate limited' });
      return;
    }
    switch (type) {
      case FrameType.INPUT: {
        const { channel, body } = decodeChannelData(payload);
        if (this.hub.draining()) return this.refuseInput(channel);
        this.channels.get(channel)?.input(body);
        return;
      }
      case FrameType.RESIZE: {
        const { channel, cols, rows } = decodeResize(payload);
        this.channels.get(channel)?.resize(clampDim(cols), clampDim(rows));
        return;
      }
      case FrameType.LIST:
        return this.reply(FrameType.SESSIONS, { sessions: await this.hub.ops.list() });
      case FrameType.LISTPORTS:
        return this.reply(FrameType.PORTS, { ports: await this.hub.ops.listPorts() });
    }
    const req = parseJson(payload);
    const resp = RESPONSE_OF.get(type) as FrameType;
    if (!req) return this.reply(resp, { ok: false, error: 'bad json' });
    switch (type) {
      case FrameType.ATTACH:
        return this.attach(req);
      case FrameType.DETACH: {
        const tap = isChannel(req.channel) ? this.channels.get(req.channel) : undefined;
        if (!tap) return this.reply(resp, { channel: req.channel, ok: false, error: 'channel not attached' });
        this.channels.delete(req.channel as number);
        await tap.leave(this);
        return this.reply(resp, { channel: req.channel, ok: true });
      }
      case FrameType.CLOSE:
        return this.close(req);
      case FrameType.CREATE:
        return this.create(req);
      case FrameType.KILLPORT: {
        const port = req.port;
        if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
          return this.reply(resp, { ok: false, error: 'bad port' });
        }
        const refusal = await portKillRefusal(this.hub.ops, port, this.hub.hostPort);
        if (refusal) return this.reply(resp, { ok: false, error: refusal });
        return this.reply(resp, await this.hub.ops.killPort(port));
      }
      case FrameType.DIAL:
        return this.reply(resp, { channel: req.channel, ok: false, error: 'port forwarding is not available on remote hosts' });
    }
  }

  private async attach(req: Json): Promise<void> {
    const { id, channel } = req;
    if (!validSessionId(id) || !isChannel(channel)) {
      return this.reply(FrameType.ATTACHED, { channel, ok: false, error: 'bad request' });
    }
    await this.hub.restartSettled(id);
    if (this.channels.has(channel)) {
      return this.reply(FrameType.ATTACHED, { channel, ok: false, error: 'channel in use' });
    }
    if ([...this.channels.values()].some((t) => t.id === id)) {
      return this.reply(FrameType.ATTACHED, { channel, ok: false, error: 'session already attached on this connection' });
    }
    const tap = this.hub.tap(id);
    const r = await tap.join(this, channel);
    if (tap.restarted) {
      if (r.ok) await tap.leave(this);
      return this.attach(req);
    }
    if (!r.ok) return this.reply(FrameType.ATTACHED, { channel, ok: false, error: r.error });
    if (this.closed) return tap.leave(this);
    this.channels.set(channel, tap);
    this.reply(FrameType.ATTACHED, { channel, ok: true });
    const h = tap.history();
    if (h.length > 0) this.deliver(FrameType.HISTORY, channel, h);
    if (tap.ended) this.deliverEnded(channel, 'exit');
  }

  private async close(req: Json): Promise<void> {
    const tap = isChannel(req.channel) ? this.channels.get(req.channel) : undefined;
    if (!tap) return this.reply(FrameType.CLOSED, { channel: req.channel, ok: false, error: 'channel not attached' });
    if (this.hub.owners.get(tap.id) !== ownerKey(this.principal.identity)) {
      return this.reply(FrameType.CLOSED, { channel: req.channel, ok: false, error: 'forbidden: only the session owner can close it' });
    }
    this.channels.delete(req.channel as number);
    await tap.closeSession();
    this.hub.dropOwner(tap.id);
    this.reply(FrameType.CLOSED, { channel: req.channel, ok: true });
  }

  /**
   * A viewer-named id must look minted or already be this host's, and never a published session's.
   * `record` is false for a session that predates owner rows, so its first resumer doesn't become its owner.
   */
  private async pinCheck(sessionId: string): Promise<{ ok: boolean; record: boolean }> {
    const st = (await this.hub.pinState?.(sessionId)) ?? { owned: false, published: false, known: false };
    return { ok: !st.published && (V4_UUID_RE.test(sessionId) || st.owned), record: st.owned || !st.known };
  }

  private async create(req: Json): Promise<void> {
    const { id } = req;
    if (!validSessionId(id)) return this.reply(FrameType.CREATED, { id, ok: false, error: 'bad session id' });
    await this.hub.restartSettled(id);
    if (this.hub.draining()) return this.reply(FrameType.CREATED, { id, ok: false, error: DRAINING_CREATE_ERROR });
    const gated = hostCreateArgs(req.args);
    if (!gated) return this.reply(FrameType.CREATED, { id, ok: false, error: 'forbidden: unsupported create args' });
    let record = true;
    if (gated.fromViewer) {
      let pin: { ok: boolean; record: boolean };
      try {
        pin = await this.pinCheck(gated.sessionId);
      } catch (err) {
        this.hub.log?.log('error', 'session id lookup failed', { id, error: err });
        return this.reply(FrameType.CREATED, { id, ok: false, error: OWNER_REFUSED_ERROR });
      }
      if (!pin.ok) return this.reply(FrameType.CREATED, { id, ok: false, error: 'forbidden: unsupported session id' });
      record = pin.record;
    }
    const r = await this.hub.createSession(this.principal, id, gated, dim(req.cols, 80), dim(req.rows, 24), { record });
    this.reply(FrameType.CREATED, { id, ok: r.ok, ...(r.error ? { error: r.error } : {}) });
  }
}
