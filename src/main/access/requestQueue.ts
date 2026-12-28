// The request queue GitHub and network access requests share (D260): one
// pending request per key while it waits (later asks join it), a timeout per
// request, an "answering" latch so a timeout can't race an answer being
// written, and the deny memory.

export type SetTimer = (fn: () => void, ms: number) => () => void;

export const defaultSetTimer: SetTimer = (fn, ms) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

export interface QueuedView {
  id: string;
  workspaceId: string;
  timeoutAt: number;
}

export interface Pending<V extends QueuedView, R> {
  view: V;
  waiters: Array<(r: R) => void>;
  cancelTimer: () => void;
  /** An answer is being written; the timeout and a second answer wait for it. */
  answering: boolean;
}

export interface RequestQueueOpts<V> {
  now: () => number;
  setTimer: SetTimer;
  /** Copy of a view for listeners; views are mutated while pending (joins). */
  copy: (v: V) => V;
  onChanged: (views: V[]) => void;
}

/** Keys are `<workspaceId>\n<rest>` so a workspace's entries can be dropped together. */
export const accessKey = (workspaceId: string, rest: string): string => `${workspaceId}\n${rest}`;

export class AccessRequestQueue<V extends QueuedView, R> {
  private readonly waiting = new Map<string, Pending<V, R>>();
  private readonly denied = new Map<string, number>();

  constructor(private readonly o: RequestQueueOpts<V>) {}

  views(): V[] {
    return [...this.waiting.values()].map((p) => this.o.copy(p.view));
  }

  get(key: string): Pending<V, R> | undefined {
    return this.waiting.get(key);
  }

  entries(): IterableIterator<[string, Pending<V, R>]> {
    return this.waiting.entries();
  }

  find(requestId: string): [string, Pending<V, R>] | undefined {
    return [...this.waiting].find(([, p]) => p.view.id === requestId);
  }

  pendingFor(workspaceId: string): number {
    let n = 0;
    for (const p of this.waiting.values()) if (p.view.workspaceId === workspaceId) n++;
    return n;
  }

  /** Opens a request; `onTimeout` runs once `timeoutMs` passes while it's still this request and not being answered. */
  open(key: string, view: V, timeoutMs: number, onTimeout: (key: string, p: Pending<V, R>) => void): Promise<R> {
    return new Promise<R>((resolve) => {
      const p: Pending<V, R> = { view, waiters: [resolve], cancelTimer: () => undefined, answering: false };
      this.waiting.set(key, p);
      p.cancelTimer = this.o.setTimer(() => {
        if (this.waiting.get(key) !== p || p.answering) return;
        onTimeout(key, p);
      }, timeoutMs);
    });
  }

  join(p: Pending<V, R>): Promise<R> {
    return new Promise((resolve) => p.waiters.push(resolve));
  }

  /** Runs `apply` with the answering latch held; a request whose time ran out meanwhile gets `onLate` after. */
  async answering(key: string, p: Pending<V, R>, apply: () => Promise<void>, onLate: () => void): Promise<void> {
    if (p.answering) throw new Error('This request is already being answered.');
    p.answering = true;
    try {
      await apply();
    } finally {
      p.answering = false;
      if (this.waiting.get(key) === p && p.view.timeoutAt <= this.o.now()) onLate();
    }
  }

  /** `expect`: settle only that request, not a newer one that reused the key. */
  settle(key: string, r: R, expect?: Pending<V, R>): void {
    const p = this.waiting.get(key);
    if (!p || (expect && p !== expect)) return;
    this.waiting.delete(key);
    p.cancelTimer();
    for (const w of p.waiters) w(r);
    this.changed();
  }

  changed(): void {
    try {
      this.o.onChanged(this.views());
    } catch {
      /* a listener never fails a request */
    }
  }

  deny(key: string, ms: number): void {
    this.denied.set(key, this.o.now() + ms);
  }

  recentlyDenied(key: string): boolean {
    const until = this.denied.get(key);
    if (until === undefined) return false;
    if (until > this.o.now()) return true;
    this.denied.delete(key);
    return false;
  }

  /** Settles the workspace's pending requests with `r` and forgets its denials. */
  forgetWorkspace(workspaceId: string, r: R): void {
    for (const [k, p] of this.waiting) if (p.view.workspaceId === workspaceId) this.settle(k, r);
    for (const k of this.denied.keys()) if (k.startsWith(`${workspaceId}\n`)) this.denied.delete(k);
  }
}
