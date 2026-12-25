import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { BrokerClient } from '../broker.js';
import { BrokerDialer } from './brokerDial.js';

class FakeClient extends EventEmitter {
  dials: unknown[] = [];
  closed = false;
  constructor(private readonly reply: { ok: boolean; error?: string }) {
    super();
  }
  async ready(): Promise<void> {}
  async dial(channel: number, port: number, target?: unknown): Promise<{ channel: number; ok: boolean; error?: string }> {
    this.dials.push({ channel, port, target });
    return { channel, ...this.reply };
  }
  async closeChannel(): Promise<unknown> {
    return {};
  }
  sendInput(): void {}
  close(): void {
    this.closed = true;
  }
}

function setup(reply = { ok: true } as { ok: boolean; error?: string }) {
  let now = 0;
  const clients: FakeClient[] = [];
  const assertSupported = vi.fn(async () => undefined);
  const networkFacts = vi.fn(async () => ({
    attachments: [{ name: 'fleet-W1', networkId: 'n1', gateway: '172.30.0.1' }],
    networks: [{ id: 'n1', name: 'fleet-W1', labels: { 'claude-fleet.owner': 'W1' }, ipam: [{ subnet: '172.30.0.0/16', gateway: '172.30.0.1' }] }]
  }));
  const dialer = new BrokerDialer({
    endpoint: async () => '/tmp/broker.sock',
    networkFacts,
    assertSupported,
    makeClient: () => {
      const c = new FakeClient(reply);
      clients.push(c);
      return c as unknown as BrokerClient;
    },
    now: () => now
  });
  return { dialer, clients, assertSupported, networkFacts, tick: (ms: number) => (now += ms) };
}

describe('BrokerDialer', () => {
  it('dials host with the owned-network scope', async () => {
    const { dialer, clients } = setup();
    const stream = await dialer.dial('W1', 'app', 3000);
    expect(clients[0].dials).toEqual([{ channel: 1, port: 3000, target: { host: 'app', allow: ['172.30.0.0/16'], deny: ['172.30.0.1'] } }]);
    stream.destroy();
    await new Promise((r) => setImmediate(r));
    expect(clients[0].closed).toBe(true);
  });

  it('throws the broker refusal and closes the client', async () => {
    const { dialer, clients } = setup({ ok: false, error: '10.0.0.5 is a private address' });
    await expect(dialer.dial('W1', '10.0.0.5', 80)).rejects.toThrow('private address');
    expect(clients[0].closed).toBe(true);
  });

  it('refuses before dialing when the broker lacks dial-host', async () => {
    const { dialer, clients, assertSupported } = setup();
    assertSupported.mockRejectedValueOnce(new Error('Recreate the workspace to use the browser (runner image too old)'));
    await expect(dialer.dial('W1', 'localhost', 3000)).rejects.toThrow('runner image too old');
    expect(clients).toHaveLength(0);
  });

  it('caches the feature check and the scope, then refreshes them', async () => {
    const { dialer, assertSupported, networkFacts, tick } = setup();
    await dialer.dial('W1', 'a', 1);
    await dialer.dial('W1', 'a', 1);
    expect(assertSupported).toHaveBeenCalledTimes(1);
    expect(networkFacts).toHaveBeenCalledTimes(1);
    tick(11_000);
    await dialer.dial('W1', 'a', 1);
    expect(networkFacts).toHaveBeenCalledTimes(2);
    expect(assertSupported).toHaveBeenCalledTimes(1);
    tick(60_000);
    await dialer.dial('W1', 'a', 1);
    expect(assertSupported).toHaveBeenCalledTimes(2);
  });

  it('falls back to an empty scope when Docker facts are unavailable', async () => {
    const { dialer, networkFacts } = setup();
    networkFacts.mockRejectedValueOnce(new Error('daemon down'));
    expect(await dialer.scope('W1')).toEqual({ allow: [], deny: [] });
  });
});
