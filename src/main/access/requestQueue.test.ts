import { describe, expect, it } from 'vitest';
import { AccessRequestQueue, accessKey } from './requestQueue.js';
import { GrantTimers } from './grantTimers.js';

function clock() {
  let now = 0;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return () => (t.live = false);
    },
    advance(ms: number) {
      now += ms;
      for (const t of [...timers]) if (t.live && t.at <= now) { t.live = false; t.fn(); }
    }
  };
}

describe('AccessRequestQueue', () => {
  it('opens, joins, times out, and remembers denials per key', async () => {
    const c = clock();
    const seen: number[] = [];
    const q = new AccessRequestQueue<{ id: string; workspaceId: string; timeoutAt: number }, string>({ ...c, copy: (v) => ({ ...v }), onChanged: (l) => seen.push(l.length) });
    const k = accessKey('w', 'x');
    const a = q.open(k, { id: 'r1', workspaceId: 'w', timeoutAt: 100 }, 100, (key, p) => q.settle(key, 'timeout', p));
    const b = q.join(q.get(k)!);
    expect(q.pendingFor('w')).toBe(1);
    c.advance(100);
    await expect(Promise.all([a, b])).resolves.toEqual(['timeout', 'timeout']);
    expect(seen.at(-1)).toBe(0);
    q.deny(k, 50);
    expect(q.recentlyDenied(k)).toBe(true);
    c.advance(50);
    expect(q.recentlyDenied(k)).toBe(false);
  });

  it('holds the timeout while an answer is written, then times out a late one', async () => {
    const c = clock();
    const q = new AccessRequestQueue<{ id: string; workspaceId: string; timeoutAt: number }, string>({ ...c, copy: (v) => ({ ...v }), onChanged: () => undefined });
    const k = accessKey('w', 'x');
    const r = q.open(k, { id: 'r1', workspaceId: 'w', timeoutAt: 10 }, 10, (key, p) => q.settle(key, 'timeout', p));
    const [key, p] = q.find('r1')!;
    await q.answering(key, p, async () => c.advance(10), () => q.settle(key, 'late', p));
    await expect(r).resolves.toBe('late');
    await expect(q.answering(key, { ...p, answering: true }, async () => undefined, () => undefined)).rejects.toThrow(/already being answered/);
  });
});

describe('GrantTimers', () => {
  it('fires at expiry, cancels, and forgets a workspace', () => {
    const c = clock();
    const t = new GrantTimers(c.setTimer, c.now);
    const fired: string[] = [];
    t.schedule('w', 'a', 10, () => fired.push('a'));
    t.schedule('w', 'b', 10, () => fired.push('b'));
    t.schedule('v', 'c', 10, () => fired.push('c'));
    t.cancel('w', 'b');
    t.forgetWorkspace('v');
    c.advance(10);
    expect(fired).toEqual(['a']);
  });
});
