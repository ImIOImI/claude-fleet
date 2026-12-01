import { describe, expect, it } from 'vitest';
import type { BrokerState } from '../main/broker.js';
import { EventHub } from './events.js';
import { createLogger } from './log.js';
import { startDrainGate, type GatePhase } from './drainGate.js';
import { fakeBroker } from './testFakes.js';

const st = (phase: BrokerState['phase'], instance = 'i1', sessions: BrokerState['sessions'] = []): BrokerState =>
  ({ instance, phase, sessions, ...(phase !== 'serving' ? { softAt: 100, hardAt: 200 } : {}) });

function rig(opts: { legacyMs?: number; now?: () => number } = {}) {
  const broker = fakeBroker([]);
  const events = new EventHub();
  const sent: Array<{ channel: string; payload: unknown }> = [];
  events.add({ send: (t) => sent.push(JSON.parse(t)) });
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const schedule = (fn: () => void, ms: number) => {
    const t = { fn, ms, live: true };
    timers.push(t);
    return () => { t.live = false; };
  };
  const fire = (ms: number) => { for (const t of timers.filter((x) => x.live && x.ms === ms)) { t.live = false; t.fn(); } };
  const lines: Array<Record<string, unknown>> = [];
  const gate = startDrainGate({ ops: broker.ops, log: createLogger((l) => lines.push(JSON.parse(l))), events, schedule, legacyMs: opts.legacyMs ?? 5000, retryMs: 1000, retryMaxMs: 4000, now: opts.now });
  const drain = () => sent.filter((e) => e.channel === 'broker:drain').map((e) => e.payload);
  const logged = (msg: string) => lines.filter((l) => l.msg === msg);
  return { broker, gate, drain, fire, timers, logged };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('DrainGate', () => {
  it('starts unknown, follows STATE, publishes sticky phases, remembers end reasons', async () => {
    const { broker, gate, drain } = rig();
    expect(gate.phase()).toBe('unknown');
    await tick();
    broker.pushState(st('serving'));
    expect(gate.phase()).toBe('serving');
    broker.pushState(st('draining', 'i1', [{ id: 'auto-R-s', alive: false, headless: true, ended: 'drain-interrupted' }]));
    expect(gate.phase()).toBe('draining');
    expect(gate.ended('auto-R-s')).toBe('drain-interrupted');
    broker.pushState(st('done'));
    expect(gate.phase()).toBe('draining');
    expect(drain()).toEqual([
      { phase: 'unknown', softAt: null, hardAt: null, instance: null },
      { phase: 'serving', softAt: null, hardAt: null, instance: 'i1' },
      { phase: 'draining', softAt: 100, hardAt: 200, instance: 'i1' }
    ]);
  });

  it('a dropped watch goes unknown and reconnects with doubling backoff; a new instance serves', async () => {
    const { broker, gate, fire, timers } = rig();
    await tick();
    broker.pushState(st('draining'));
    broker.setWatchable(false);
    broker.dropWatch();
    expect(gate.phase()).toBe('unknown');
    fire(1000);
    await tick();
    expect(timers.some((t) => t.live && t.ms === 2000)).toBe(true);
    broker.setWatchable(true);
    fire(2000);
    await tick();
    broker.pushState(st('serving', 'i2'));
    expect(gate.phase()).toBe('serving');
    expect(gate.last()?.instance).toBe('i2');
  });

  it('a broker that never sends STATE is legacy (treated as serving)', async () => {
    const { gate, fire, drain } = rig();
    await tick();
    fire(5000);
    expect(gate.phase()).toBe('legacy');
    expect(await gate.waitServing(10)).toBe(true);
    expect(drain().at(-1)).toEqual({ phase: 'serving', softAt: null, hardAt: null, instance: null });
  });

  it('a STATE before the legacy timer cancels it', async () => {
    const { broker, gate, fire } = rig();
    await tick();
    broker.pushState(st('draining'));
    fire(5000);
    expect(gate.phase()).toBe('draining');
  });

  it('a phase the codec mapped from an unknown value drains, as does done', async () => {
    const { broker, gate } = rig();
    await tick();
    broker.pushState(st('serving'));
    broker.pushState({ ...st('serving'), phase: 'weird' as BrokerState['phase'] });
    expect(gate.phase()).toBe('draining');
  });

  it('waitServing resolves when serving returns, or false after the bound', async () => {
    const { broker, gate, fire } = rig();
    await tick();
    broker.pushState(st('draining'));
    const seen: GatePhase[] = [];
    gate.subscribe((p) => seen.push(p));
    const w = gate.waitServing(60_000);
    broker.pushState(st('serving', 'i2'));
    expect(await w).toBe(true);
    broker.pushState(st('draining', 'i2'));
    const late = gate.waitServing(30_000);
    fire(30_000);
    expect(await late).toBe(false);
    expect(seen).toContain('serving');
  });

  it('stop closes the watch and schedules nothing more', async () => {
    const { broker, gate, timers } = rig();
    await tick();
    expect(broker.watchers.size).toBe(1);
    gate.stop();
    expect(broker.watchers.size).toBe(0);
    broker.dropWatch();
    expect(timers.filter((t) => t.live && t.ms === 1000)).toEqual([]);
  });

  it('without a watch op the gate is legacy at once', () => {
    const events = new EventHub();
    const gate = startDrainGate({ ops: {}, log: createLogger(() => undefined), events });
    expect(gate.phase()).toBe('legacy');
    gate.stop();
  });
});

describe('DrainGate watchdog', () => {
  it('a WATCH silent for 15 s after a STATE is closed and redialled; every STATE resets it', async () => {
    const { broker, gate, fire, timers } = rig();
    await tick();
    expect(timers.some((t) => t.live && t.ms === 15_000)).toBe(false);
    broker.pushState(st('draining'));
    const first = timers.find((t) => t.live && t.ms === 15_000)!;
    broker.pushState(st('draining'));
    expect(first.live).toBe(false);
    expect(timers.filter((t) => t.live && t.ms === 15_000)).toHaveLength(1);
    fire(15_000);
    expect(gate.phase()).toBe('unknown');
    expect(broker.watchers.size).toBe(0);
    expect(timers.some((t) => t.live && t.ms === 1000)).toBe(true);
    fire(1000);
    await tick();
    expect(broker.watchers.size).toBe(1);
    broker.pushState(st('serving', 'i2'));
    expect(gate.phase()).toBe('serving');
  });

  it('a legacy connection that never sent STATE is exempt', async () => {
    const { broker, gate, fire, timers } = rig();
    await tick();
    fire(5000);
    expect(gate.phase()).toBe('legacy');
    expect(timers.some((t) => t.live && t.ms === 15_000)).toBe(false);
    expect(broker.watchers.size).toBe(1);
  });

  it('a close after the watchdog fired is ignored', async () => {
    const { broker, gate, fire, timers } = rig();
    await tick();
    broker.pushState(st('serving'));
    const h = [...broker.watchers][0];
    const seen: GatePhase[] = [];
    gate.subscribe((p) => seen.push(p));
    fire(15_000);
    h.onClose();
    expect(seen).toEqual(['unknown']);
    expect(timers.filter((t) => t.live && t.ms === 1000)).toHaveLength(1);
    expect(gate.phase()).toBe('unknown');
  });
});

describe('DrainGate edge cases', () => {
  it('a watch that closes before it resolves never turns legacy', async () => {
    const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
    const schedule = (fn: () => void, ms: number) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return () => { t.live = false; };
    };
    const ops = { watch: async (h: { onState(s: BrokerState): void; onClose(): void }) => { h.onClose(); return { stop: () => undefined }; } };
    const gate = startDrainGate({ ops, log: createLogger(() => undefined), events: new EventHub(), schedule });
    await tick();
    expect(timers.some((t) => t.live && t.ms === 5000)).toBe(false);
    expect(gate.phase()).toBe('unknown');
    gate.stop();
  });
});

describe('DrainGate redial after a drained broker goes away', () => {
  it('draining A, close, failed dials, then B serving: the gate serves B and logs each dial', async () => {
    const { broker, gate, fire, logged } = rig();
    await tick();
    broker.pushState(st('draining', 'A'));
    broker.setWatchable(false);
    broker.dropWatch();
    expect(gate.phase()).toBe('unknown');
    for (const ms of [1000, 2000, 4000]) {
      fire(ms);
      await tick();
      expect(gate.phase()).toBe('unknown');
    }
    broker.setWatchable(true);
    fire(4000);
    await tick();
    broker.pushState(st('serving', 'B'));
    expect(gate.phase()).toBe('serving');
    expect(gate.last()?.instance).toBe('B');
    expect(logged('broker watch dialing')).toHaveLength(5);
    expect(logged('broker watch failed').map((l) => l.level)).toEqual(['info', 'info', 'info']);
    expect(logged('broker watch closed')).toMatchObject([{ level: 'info', instance: 'A' }]);
    expect(logged('broker watch connected')).toMatchObject([{ instance: 'A' }, { instance: 'B', phase: 'serving' }]);
  });

  it('a done broker whose WATCH stays open is hung up on and redialled; the next instance serves', async () => {
    const { broker, gate, fire, logged } = rig();
    await tick();
    broker.pushState(st('draining', 'A'));
    broker.pushState(st('done', 'A'));
    broker.pushState(st('done', 'A'));
    expect(gate.phase()).toBe('draining');
    fire(3000);
    expect(broker.watchers.size).toBe(0);
    expect(gate.phase()).toBe('unknown');
    expect(logged('broker drain done; redialing for the next instance')).toHaveLength(1);
    fire(1000);
    await tick();
    expect(broker.watchers.size).toBe(1);
    broker.pushState(st('serving', 'B'));
    expect(gate.phase()).toBe('serving');
    expect(gate.last()?.instance).toBe('B');
  });

  it('a redial that lands on the same done instance keeps backing off', async () => {
    const { broker, gate, fire, timers } = rig();
    await tick();
    broker.pushState(st('done', 'A'));
    fire(3000);
    fire(1000);
    await tick();
    broker.pushState(st('done', 'A'));
    expect(gate.phase()).toBe('draining');
    fire(3000);
    expect(timers.some((t) => t.live && t.ms === 2000)).toBe(true);
  });

  it('a dial that never settles times out and is retried; its late connection is closed', async () => {
    const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
    const schedule = (fn: () => void, ms: number) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return () => { t.live = false; };
    };
    const fire = (ms: number) => { for (const t of timers.filter((x) => x.live && x.ms === ms)) { t.live = false; t.fn(); } };
    let lateStopped = false;
    let resolveFirst: (w: { stop(): void }) => void = () => undefined;
    const handlers: Array<{ onState(s: BrokerState): void; onClose(): void }> = [];
    let n = 0;
    const ops = {
      watch: (h: { onState(s: BrokerState): void; onClose(): void }) => {
        handlers.push(h);
        return ++n === 1 ? new Promise<{ stop(): void }>((r) => { resolveFirst = r; }) : Promise.resolve({ stop: () => undefined });
      }
    };
    const lines: Array<Record<string, unknown>> = [];
    const gate = startDrainGate({ ops, log: createLogger((l) => lines.push(JSON.parse(l))), events: new EventHub(), schedule, retryMs: 1000 });
    await tick();
    expect(gate.phase()).toBe('unknown');
    fire(10_000);
    expect(lines.some((l) => l.msg === 'broker watch dial timed out; redialing')).toBe(true);
    fire(1000);
    await tick();
    expect(n).toBe(2);
    handlers[1].onState(st('serving', 'B'));
    expect(gate.phase()).toBe('serving');
    resolveFirst({ stop: () => { lateStopped = true; } });
    await tick();
    expect(lateStopped).toBe(true);
    handlers[0].onState(st('draining', 'A'));
    expect(gate.phase()).toBe('serving');
    gate.stop();
  });

  it('a long run of failed dials is logged sparsely, with a suppressed count', async () => {
    let t = 1_000_000;
    const { broker, fire, logged } = rig({ now: () => t });
    broker.setWatchable(false);
    broker.dropWatch();
    for (let i = 0; i < 10; i++) {
      fire(1000); fire(2000); fire(4000);
      await tick();
    }
    const failed = logged('broker watch failed').length;
    expect(failed).toBeLessThan(6);
    t += 30_000;
    fire(4000);
    await tick();
    const last = logged('broker watch dialing').at(-1);
    expect(last?.suppressed).toBeGreaterThan(0);
  });
});
