// Expiry timers for temporary access grants (GitHub rules and network grants).

import { accessKey, type SetTimer } from './requestQueue.js';

/** setTimeout's ceiling; a longer grant is re-armed when it fires. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export class GrantTimers {
  private readonly timers = new Map<string, () => void>();

  constructor(private readonly setTimer: SetTimer, private readonly now: () => number) {}

  /** Calls `onExpire` once `expiresAt` has passed; replaces an earlier timer for the same grant. */
  schedule(workspaceId: string, grantId: string, expiresAt: number, onExpire: () => void): void {
    const k = accessKey(workspaceId, grantId);
    this.timers.get(k)?.();
    const arm = (): void => {
      const left = expiresAt - this.now();
      this.timers.set(
        k,
        this.setTimer(() => {
          if (expiresAt > this.now()) arm();
          else onExpire();
        }, Math.max(0, Math.min(left, MAX_TIMER_MS)))
      );
    };
    arm();
  }

  cancel(workspaceId: string, grantId: string): void {
    const k = accessKey(workspaceId, grantId);
    this.timers.get(k)?.();
    this.timers.delete(k);
  }

  forgetWorkspace(workspaceId: string): void {
    for (const [k, cancel] of this.timers) {
      if (k.startsWith(`${workspaceId}\n`)) {
        cancel();
        this.timers.delete(k);
      }
    }
  }
}
