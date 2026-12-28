import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AskRouter, denyingAskHandler } from './asks';
import { ControlHttpError, GatekeeperClient, StaleRevisionError, subscribeEvents, type AskEvent, type GatekeeperEvent } from './control';
import { FakeGatekeeper } from './__fixtures__/fakeGatekeeper';

const unixOnly = process.platform === 'win32' ? describe.skip : describe;

let dir: string;
let gk: FakeGatekeeper;
let client: GatekeeperClient;

unixOnly('gatekeeper control client over a Unix socket', () => {
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gk-'));
    gk = new FakeGatekeeper();
    const sock = join(dir, 'control.sock');
    await gk.listen(sock);
    client = new GatekeeperClient({ kind: 'unix', socketPath: sock });
  });
  afterEach(async () => {
    await gk.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads health', async () => {
    expect(await client.health()).toMatchObject({ ok: true, stateRevision: 0 });
  });

  it('PUTs state and maps a stale revision to StaleRevisionError', async () => {
    const s = { revision: 5, egress: { denyCidrs: [] }, workspaces: [] };
    expect(await client.putState(s)).toEqual({ stateRevision: 5 });
    await expect(client.putState({ ...s, revision: 4 })).rejects.toMatchObject({ sent: 4, current: 5 });
    await expect(client.putState({ ...s, revision: 3 })).rejects.toBeInstanceOf(StaleRevisionError);
    expect(gk.states.map((x) => x.revision)).toEqual([5]);
  });

  it('posts ask decisions', async () => {
    await client.decideAsk('ask/1', 'allow');
    expect(gk.decisions).toEqual([{ askId: 'ask/1', decision: 'allow' }]);
  });

  it('streams NDJSON events, reconnects after a drop and calls onConnect each time', async () => {
    const events: GatekeeperEvent[] = [];
    const onConnect = vi.fn();
    const sub = subscribeEvents(client, { onEvent: (e) => events.push(e), onConnect, minDelayMs: 10, maxDelayMs: 20 });
    await vi.waitFor(() => expect(gk.streams.size).toBe(1));
    gk.emit({ type: 'decision', workspaceId: 'W', subject: 'workspace', destination: 'a.com:443', decision: 'deny', source: 'policy', at: 1 });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    gk.dropStreams();
    await vi.waitFor(() => expect(onConnect).toHaveBeenCalledTimes(2));
    gk.emit({ type: 'connection', workspaceId: 'W', subject: 'workspace', destination: 'a.com:443', bytesUp: 1, bytesDown: 2, durationMs: 3, at: 2 });
    await vi.waitFor(() => expect(events).toHaveLength(2));
    sub.close();
    await vi.waitFor(() => expect(gk.streams.size).toBe(0));
  });

  it('keeps retrying while the gatekeeper is down', async () => {
    const sock = join(dir, 'later.sock');
    const late = new GatekeeperClient({ kind: 'unix', socketPath: sock });
    const onDisconnect = vi.fn();
    const onConnect = vi.fn();
    const sub = subscribeEvents(late, { onEvent: () => {}, onConnect, onDisconnect, minDelayMs: 10, maxDelayMs: 20 });
    await vi.waitFor(() => expect(onDisconnect.mock.calls.length).toBeGreaterThan(1));
    const g2 = new FakeGatekeeper();
    await g2.listen(sock);
    await vi.waitFor(() => expect(onConnect).toHaveBeenCalledTimes(1));
    sub.close();
    await g2.close();
  });

  it('routes asks to an injected handler and defaults to deny with an audit row', async () => {
    const audit = vi.fn();
    const router = new AskRouter(denyingAskHandler(audit));
    const ask: AskEvent = { type: 'ask', askId: 'a1', workspaceId: 'W', subject: 'containers', destination: 'pypi.org:443', category: 'internet', at: 1 };
    const sub = subscribeEvents(client, { onEvent: (e) => e.type === 'ask' && void router.handle(client, e), minDelayMs: 10 });
    await vi.waitFor(() => expect(gk.streams.size).toBe(1));
    gk.emit(ask);
    await vi.waitFor(() => expect(gk.decisions).toEqual([{ askId: 'a1', decision: 'deny' }]));
    expect(audit).toHaveBeenCalledWith({ ask, decision: 'deny', reason: 'no approver connected' });

    router.setHandler(async () => 'allow');
    gk.emit({ ...ask, askId: 'a2' });
    await vi.waitFor(() => expect(gk.decisions.at(-1)).toEqual({ askId: 'a2', decision: 'allow' }));

    router.setHandler(async () => {
      throw new Error('popup crashed');
    });
    gk.emit({ ...ask, askId: 'a3' });
    await vi.waitFor(() => expect(gk.decisions.at(-1)).toEqual({ askId: 'a3', decision: 'deny' }));
    sub.close();
  });

  it('posts nothing for a null decision, treats a settled ask (404) as done, and forwards settle events', async () => {
    const settled = vi.fn();
    const router = new AskRouter(denyingAskHandler(vi.fn()));
    const ask: AskEvent = { type: 'ask', askId: 'n1', workspaceId: 'W', subject: 'workspace', destination: 'a.com:443', category: 'internet', at: 1 };
    const decideAsk = vi.fn(async () => undefined);
    router.setHandler(async () => null, settled);
    await expect(router.handle({ decideAsk }, ask)).resolves.toBeNull();
    expect(decideAsk).not.toHaveBeenCalled();
    router.setHandler(async () => 'allow', settled);
    await expect(router.handle({ decideAsk: async () => { throw new ControlHttpError(404, ''); } }, ask)).resolves.toBe('allow');
    await expect(router.handle({ decideAsk: async () => { throw new ControlHttpError(500, 'x'); } }, ask)).rejects.toThrow(/500/);
    router.settled({ type: 'decision', askId: 'n1', workspaceId: 'W', subject: 'workspace', destination: 'a.com:443', decision: 'timeout', source: 'policy', at: 2 });
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ askId: 'n1', decision: 'timeout' }));
    router.setHandler(null);
    router.settled({ type: 'decision', askId: 'n2', workspaceId: 'W', subject: 'workspace', destination: 'a.com:443', decision: 'timeout', source: 'policy', at: 3 });
    expect(settled).toHaveBeenCalledTimes(1);
  });
});
