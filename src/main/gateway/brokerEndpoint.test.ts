import { describe, expect, it } from 'vitest';
import { readyThroughGateway } from './brokerEndpoint.js';

function fakeClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

describe('readyThroughGateway', () => {
  it('retries until the link is up and closes each failed client', async () => {
    const clock = fakeClock();
    let n = 0;
    const closed: number[] = [];
    const client = await readyThroughGateway(() => {
      const id = ++n;
      return {
        id,
        ready: async () => {
          if (id < 4) throw new Error('Client network socket disconnected before secure TLS connection was established');
        },
        close: () => void closed.push(id)
      };
    }, clock);
    expect(client.id).toBe(4);
    expect(closed).toEqual([1, 2, 3]);
    expect(clock.now()).toBe(250 + 500 + 1000);
  });

  it('gives up with the last error once the budget is spent', async () => {
    const clock = fakeClock();
    let n = 0;
    await expect(
      readyThroughGateway(
        () => ({ ready: async () => { throw new Error(`refused ${++n}`); }, close: () => undefined }),
        { ...clock, budgetMs: 5_000 }
      )
    ).rejects.toThrow(/refused \d+/);
    expect(clock.now()).toBeLessThanOrEqual(5_000);
    expect(n).toBeGreaterThan(3);
  });
});
