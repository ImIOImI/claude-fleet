// Pushes desired state to gatekeeper with a monotonic revision. Pushes are
// serialized and coalesced: a change during a push triggers one more push.

import { StaleRevisionError, type GatekeeperClient } from './control.js';
import type { GatewayState } from './state.js';

export interface StatePusherDeps {
  client: Pick<GatekeeperClient, 'putState' | 'health'>;
  collect: () => Promise<Omit<GatewayState, 'revision'>>;
  onError?: (e: unknown) => void;
  onPushed?: (state: GatewayState) => void;
  /** Seeded from the clock so a restarted app never reuses a revision a still-running gatekeeper has seen. */
  initialRevision?: number;
  retryDelayMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

export class StatePusher {
  private revision: number;
  private running: Promise<void> | null = null;
  private dirty = false;
  private retryTimer: unknown = null;
  private stopped = false;
  last: GatewayState | null = null;

  constructor(private readonly deps: StatePusherDeps) {
    this.revision = deps.initialRevision ?? Date.now();
  }

  get currentRevision(): number {
    return this.revision;
  }

  /** Resolves when the push that includes this request has finished (or failed). */
  push(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      this.dirty = true;
      return this.running;
    }
    this.running = this.loop().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer !== null) (this.deps.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout)))(this.retryTimer);
    this.retryTimer = null;
  }

  private async loop(): Promise<void> {
    do {
      this.dirty = false;
      try {
        await this.pushOnce();
      } catch (e) {
        this.deps.onError?.(e);
        this.scheduleRetry();
        return;
      }
    } while (this.dirty && !this.stopped);
  }

  private async pushOnce(): Promise<void> {
    const body = await this.deps.collect();
    try {
      await this.send(body);
    } catch (e) {
      if (!(e instanceof StaleRevisionError)) throw e;
      const seen = e.current ?? (await this.deps.client.health()).stateRevision ?? 0;
      this.revision = Math.max(this.revision, seen);
      await this.send(body);
    }
  }

  private async send(body: Omit<GatewayState, 'revision'>): Promise<void> {
    this.revision += 1;
    const state: GatewayState = { revision: this.revision, ...body };
    await this.deps.client.putState(state);
    this.last = state;
    this.deps.onPushed?.(state);
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer !== null) return;
    const setTimer = this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.retryTimer = setTimer(() => {
      this.retryTimer = null;
      void this.push();
    }, this.deps.retryDelayMs ?? 5_000);
  }
}
