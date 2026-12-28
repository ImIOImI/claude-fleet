import { describe, expect, it, vi } from 'vitest';
import { StaleRevisionError } from './control';
import { StatePusher } from './pusher';
import type { GatewayState } from './state';

const body = { egress: { denyCidrs: [] }, workspaces: [] };

function client(opts: { reject?: (s: GatewayState) => boolean; stateRevision?: number } = {}) {
  const seen: number[] = [];
  return {
    seen,
    putState: vi.fn(async (s: GatewayState) => {
      if (opts.reject?.(s)) throw new StaleRevisionError(s.revision);
      seen.push(s.revision);
      return { stateRevision: s.revision };
    }),
    health: vi.fn(async () => ({ ok: true, stateRevision: opts.stateRevision }))
  };
}

describe('StatePusher', () => {
  it('sends strictly increasing revisions seeded from the given start', async () => {
    const c = client();
    const p = new StatePusher({ client: c, collect: async () => body, initialRevision: 100 });
    await p.push();
    await p.push();
    expect(c.seen).toEqual([101, 102]);
    expect(p.last?.revision).toBe(102);
  });

  it('seeds from the clock by default so a restarted app outranks its previous run', () => {
    const before = Date.now();
    expect(new StatePusher({ client: client(), collect: async () => body }).currentRevision).toBeGreaterThanOrEqual(before);
  });

  it('on 409 jumps past the gatekeeper\'s revision and retries once', async () => {
    const c = client({ reject: (s) => s.revision <= 500, stateRevision: 500 });
    const p = new StatePusher({ client: c, collect: async () => body, initialRevision: 10 });
    await p.push();
    expect(c.seen).toEqual([501]);
  });

  it('uses the revision a 409 reports without asking health', async () => {
    const seen: number[] = [];
    const c = {
      putState: vi.fn(async (st: GatewayState) => {
        if (st.revision <= 900) throw new StaleRevisionError(st.revision, 900);
        seen.push(st.revision);
        return { stateRevision: st.revision };
      }),
      health: vi.fn()
    };
    await new StatePusher({ client: c, collect: async () => body, initialRevision: 1 }).push();
    expect(seen).toEqual([901]);
    expect(c.health).not.toHaveBeenCalled();
  });

  it('coalesces pushes requested during a push into one more', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let collects = 0;
    const c = client();
    const p = new StatePusher({
      client: c,
      collect: async () => {
        collects++;
        if (collects === 1) await gate;
        return body;
      },
      initialRevision: 0
    });
    const a = p.push();
    const b = p.push();
    const c2 = p.push();
    release();
    await Promise.all([a, b, c2]);
    expect(collects).toBe(2);
    expect(c.seen).toEqual([1, 2]);
  });

  it('reports a failure and schedules a retry', async () => {
    const timers: (() => void)[] = [];
    const onError = vi.fn();
    let fail = true;
    const c = {
      putState: vi.fn(async (s: GatewayState) => {
        if (fail) throw new Error('ECONNREFUSED');
        return { stateRevision: s.revision };
      }),
      health: vi.fn()
    };
    const p = new StatePusher({ client: c, collect: async () => body, initialRevision: 0, onError, setTimer: (fn) => timers.push(fn) });
    await p.push();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(timers).toHaveLength(1);
    fail = false;
    timers[0]();
    await vi.waitFor(() => expect(p.last?.revision).toBe(2));
  });
});
