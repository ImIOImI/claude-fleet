// Test doubles shared by the host's unit tests (not shipped: only *.test.ts import it).
import { FrameReader, FrameType, decodeChannelData, encodeChannelData, encodeFrame, encodeJSONFrame } from '../main/broker.js';
import type { BrokerPortInfo, BrokerScriptResult, BrokerScriptSpec, BrokerState } from '../main/broker.js';
import type { Identity } from '../main/identity/types.js';
import type { BrokerOps, Upstream, UpstreamHandlers } from './brokerOps.js';
import type { ViewerSink } from './attachHub.js';

export const TOKEN = 'gho_' + 'T'.repeat(36);

export function person(login: string, id: number, teams: string[] = []): Identity {
  return { provider: 'github', kind: 'user', login, id, name: null, avatarUrl: null, teams };
}

export interface FakeSession {
  handlers: UpstreamHandlers | null;
  inputs: Buffer[];
  resizes: Array<[number, number]>;
  closed: boolean;
  detached: number;
  dead: boolean;
}

export function fakeBroker(initial: string[] = []) {
  const sessions = new Map<string, FakeSession>();
  const created: Array<{ id: string; args: string[]; headless?: boolean; script?: BrokerScriptSpec }> = [];
  const scripts = new Map<string, { spec: BrokerScriptSpec; result: BrokerScriptResult | null; released: boolean }>();
  const noResult = (r: Partial<BrokerScriptResult>): BrokerScriptResult => ({
    ok: true, alive: false, exitCode: -1, timedOut: false, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, ...r
  });
  const killed: number[] = [];
  const closes: string[] = [];
  const ports: BrokerPortInfo[] = [{ port: 3000, session: 's1' }];
  const add = (id: string): FakeSession => {
    const s: FakeSession = { handlers: null, inputs: [], resizes: [], closed: false, detached: 0, dead: false };
    sessions.set(id, s);
    return s;
  };
  for (const id of initial) add(id);
  let attachCalls = 0;
  const watchers = new Set<{ onState(s: BrokerState): void; onClose(): void }>();
  let watchable = true;
  const ops: BrokerOps = {
    async attach(id, h) {
      attachCalls++;
      const s = sessions.get(id);
      if (!s) return { ok: false, error: 'no such session' };
      if (s.handlers) return { ok: false, error: 'already attached' };
      s.handlers = h;
      const upstream: Upstream = {
        input: (d) => s.inputs.push(d),
        resize: (c, r) => s.resizes.push([c, r]),
        async closeSession() {
          s.closed = true;
          s.handlers = null;
        },
        async detach() {
          s.detached++;
          // As the real broker: the detach is a round-trip, not instant.
          await new Promise((r) => setTimeout(r, 0));
          s.handlers = null;
        }
      };
      return { ok: true, upstream };
    },
    async create(id, _c, _r, args, opts) {
      if (sessions.has(id)) return { ok: false, error: 'session id in use' };
      add(id);
      created.push({ id, args, ...(opts?.headless ? { headless: true } : {}), ...(opts?.script ? { script: opts.script } : {}) });
      if (opts?.script) scripts.set(id, { spec: opts.script, result: null, released: false });
      return { ok: true };
    },
    async close(id) {
      closes.push(id);
      const s = sessions.get(id);
      // As the real broker: a fresh connection can't ATTACH a live session another connection holds.
      if (s?.handlers && !s.dead) return { ok: false, error: 'session: already attached' };
      sessions.delete(id);
      return { ok: true };
    },
    async watch(h) {
      if (!watchable) throw new Error('broker unreachable');
      watchers.add(h);
      return { stop: () => watchers.delete(h) };
    },
    async list() {
      return [...sessions.keys()].map((id) => {
        const sc = scripts.get(id);
        const s = sessions.get(id)!;
        if (!sc) return { id, alive: !s.closed && !s.dead };
        return { id, alive: sc.result == null, ...(sc.result?.ended ? { ended: sc.result.ended } : {}) };
      });
    },
    async listPorts() {
      return ports.map((p) => ({ ...p }));
    },
    async killPort(port) {
      killed.push(port);
      return { ok: true };
    },
    async result(id, release) {
      const s = scripts.get(id);
      if (!s || s.released) return noResult({ ok: false, error: 'session: not found' });
      if (release) {
        // As the real broker: a live one's group is SIGKILLed and it ends 'released'.
        s.result ??= noResult({ exitCode: 137, ended: 'released' });
        s.released = true;
        sessions.delete(id);
      }
      return s.result ?? noResult({ alive: true });
    },
    async status() {
      return null;
    }
  };
  return {
    ops, sessions, created, killed, closes, ports, attachCalls: () => attachCalls, watchers, scripts,
    finishScript: (id: string, r: Partial<BrokerScriptResult>) => {
      scripts.get(id)!.result = noResult({ exitCode: 0, ended: 'exit', ...r });
    },
    pushState: (s: BrokerState) => { for (const w of [...watchers]) w.onState(s); },
    dropWatch: () => { for (const w of [...watchers]) { watchers.delete(w); w.onClose(); } },
    setWatchable: (v: boolean) => { watchable = v; },
    /** claude exits: the upstream gets ENDED and the session stays listed, dead. */
    end: (id: string) => {
      const s = sessions.get(id)!;
      s.dead = true;
      const h = s.handlers;
      s.handlers = null;
      h?.onEnded();
    }
  };
}

export interface Received {
  type: FrameType;
  json?: Record<string, unknown>;
  channel?: number;
  body?: Buffer;
}

const DATA_FRAMES = new Set([FrameType.OUTPUT, FrameType.HISTORY, FrameType.INPUT]);

export function decodeAll(buf: Buffer): Received[] {
  const r = new FrameReader();
  r.push(buf);
  const out: Received[] = [];
  for (const f of r.consume()) {
    if (DATA_FRAMES.has(f.type)) {
      const { channel, body } = decodeChannelData(f.payload);
      out.push({ type: f.type, channel, body });
    } else {
      out.push({ type: f.type, json: JSON.parse(f.payload.toString('utf8')) as Record<string, unknown> });
    }
  }
  return out;
}

export function sinkRecorder() {
  const frames: Received[] = [];
  const closes: Array<[number, string]> = [];
  const sink: ViewerSink = {
    send: (f) => frames.push(...decodeAll(f)),
    close: (code, reason) => closes.push([code, reason])
  };
  return { sink, frames, closes };
}

export const jsonFrame = encodeJSONFrame;
export const inputFrame = (channel: number, s: string): Buffer =>
  encodeFrame(FrameType.INPUT, encodeChannelData(channel, Buffer.from(s)));
export function resizeFrame(channel: number, cols: number, rows: number): Buffer {
  const p = Buffer.alloc(8);
  p.writeUInt32BE(channel, 0);
  p.writeUInt16BE(cols, 4);
  p.writeUInt16BE(rows, 6);
  return encodeFrame(FrameType.RESIZE, p);
}
