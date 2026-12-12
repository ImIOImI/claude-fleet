import { describe, expect, it, vi } from 'vitest';
import { FrameType, MAX_FRAME_PAYLOAD, encodeChannelData, encodeFrame } from '../main/broker.js';
import type { Tier } from '../main/identity/grants.js';
import { AttachHub, AUTOMATION_RESTART_ERROR, DRAINING_CREATE_ERROR, MAX_PENDING_BYTES, MAX_PENDING_FRAMES, ReplayBuffer, RestartError, trimToSafeStart, type AttachHubOptions } from './attachHub.js';
import { sessionSettings } from './attribution.js';
import { ownerOfIdentity, type OwnerClaim } from './sessionOwners.js';
import { createLogger } from './log.js';
import { RUNNER_HOOK_SETTINGS } from '../main/claudeArgs.js';
import { fakeBroker, inputFrame, jsonFrame, person, resizeFrame, sinkRecorder } from './testFakes.js';

const alice = person('alice', 1);
const bob = person('bob', 2);
const UUID = '0b7e6c1e-1f6a-4c55-9c39-6f1f8d6c2a11';
const UUID2 = '1c8e7d2f-2a7b-4d66-8d4a-7a2a9e7d3b22';
/** A v1 UUID: a viewer may pin it only as a session this host already owns. */
const V1 = 'a8098c1a-f86e-11da-bd1a-00112444be1e';
const PINNED = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** The `--settings` value a CREATE by alice carries. */
const SETTINGS_ARG = sessionSettings(ownerOfIdentity(alice))!;

function setup(tier: Tier, sessions = ['s1'], who = alice) {
  const broker = fakeBroker(sessions);
  const hub = new AttachHub(broker.ops);
  const rec = sinkRecorder();
  const v = hub.viewer({ identity: who, tier }, rec.sink);
  return { broker, hub, rec, v };
}

const last = (rec: ReturnType<typeof sinkRecorder>) => rec.frames[rec.frames.length - 1];

describe('per-frame tier gating', () => {
  // Each row: frame, the tier it needs, the response type a denial is answered with (null = silently dropped).
  const rows: Array<[string, () => Buffer, Tier, FrameType | null]> = [
    ['ATTACH', () => jsonFrame(FrameType.ATTACH, { id: 's1', channel: 7 }), 'read', FrameType.ATTACHED],
    ['LIST', () => encodeFrame(FrameType.LIST, Buffer.alloc(0)), 'read', FrameType.SESSIONS],
    ['LISTPORTS', () => encodeFrame(FrameType.LISTPORTS, Buffer.alloc(0)), 'read', FrameType.PORTS],
    ['KILLPORT', () => jsonFrame(FrameType.KILLPORT, { port: 3000 }), 'steer', FrameType.KILLED],
    ['DIAL', () => jsonFrame(FrameType.DIAL, { channel: 9, port: 3000 }), 'steer', FrameType.DIALED],
    ['CREATE', () => jsonFrame(FrameType.CREATE, { id: 'new1', cols: 80, rows: 24 }), 'session', FrameType.CREATED]
  ];
  const tiers: Tier[] = ['read', 'steer', 'session'];
  const rank = (t: Tier) => tiers.indexOf(t);

  for (const [name, frame, need, resp] of rows) {
    for (const have of tiers) {
      const allowed = rank(have) >= rank(need);
      it(`${name} as ${have}: ${allowed ? 'allowed' : 'denied'}`, async () => {
        const { broker, rec, v } = setup(have);
        await v.receive(frame());
        const r = last(rec);
        expect(r.type).toBe(resp);
        if (allowed) {
          expect(String(r.json?.error ?? '')).not.toMatch(/forbidden/);
        } else {
          expect(r.json).toMatchObject({ ok: false, error: `forbidden: needs ${need}` });
          expect(v.denied).toBe(1);
          expect(broker.created).toEqual([]);
          expect(broker.killed).toEqual([]);
        }
      });
    }
  }

  it('DIAL is refused even for the session tier', async () => {
    const { rec, v } = setup('session');
    await v.receive(jsonFrame(FrameType.DIAL, { channel: 9, port: 3000 }));
    expect(last(rec)).toMatchObject({
      type: FrameType.DIALED,
      json: { channel: 9, ok: false, error: 'port forwarding is not available on remote hosts' }
    });
  });

  it('INPUT and RESIZE from a read viewer never reach the broker', async () => {
    const { broker, v } = setup('read');
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 7 }));
    await v.receive(inputFrame(7, 'rm -rf /\r'));
    await v.receive(resizeFrame(7, 10, 10));
    expect(broker.sessions.get('s1')!.inputs).toEqual([]);
    expect(broker.sessions.get('s1')!.resizes).toEqual([]);
    expect(v.denied).toBe(2);
  });

  it('INPUT and RESIZE from a steer viewer do reach the broker', async () => {
    const { broker, v } = setup('steer');
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 7 }));
    await v.receive(inputFrame(7, 'hi'));
    await v.receive(resizeFrame(7, 100, 30));
    expect(broker.sessions.get('s1')!.inputs.map(String)).toEqual(['hi']);
    expect(broker.sessions.get('s1')!.resizes).toEqual([[100, 30]]);
  });

  it('a tier drop applies to the next frame on an open connection', async () => {
    const { broker, v } = setup('steer');
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 7 }));
    v.principal = { ...v.principal, tier: 'read' };
    await v.receive(inputFrame(7, 'late'));
    expect(broker.sessions.get('s1')!.inputs).toEqual([]);
  });

  it.each([FrameType.OUTPUT, FrameType.HISTORY, FrameType.CREATED, FrameType.ATTACHED, FrameType.ENDED, FrameType.SESSIONS])(
    'server-only frame %d closes the connection with 1008',
    async (t) => {
      const { rec, v } = setup('session');
      await v.receive(encodeFrame(t, Buffer.from('{}')));
      expect(rec.closes).toEqual([[1008, `frame type ${t} not accepted`]]);
    }
  );

  it('a malformed frame closes with 1002', async () => {
    const { rec, v } = setup('session');
    const bad = Buffer.alloc(5);
    bad.writeUInt32BE(0, 0);
    await v.receive(bad);
    expect(rec.closes[0][0]).toBe(1002);
  });
});

describe('script sessions are never a viewer’s to start or read (D181)', () => {
  it('a viewer CREATE with script or headless reaches the broker as a plain claude CREATE', async () => {
    const { broker, v } = setup('session', []);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n', headless: true, script: { run: 'id', env: {}, dir: '/workspace/x', timeoutMs: 5000 } }));
    expect(broker.created).toHaveLength(1);
    expect(broker.created[0]).not.toHaveProperty('script');
    expect(broker.created[0]).not.toHaveProperty('headless');
    expect(broker.scripts.size).toBe(0);
  });

  it.each([FrameType.RESULT, FrameType.RESULTED])('frame %d from a viewer closes with 1008', async (t) => {
    const { broker, rec, v } = setup('session', []);
    await v.receive(jsonFrame(t, { id: 's1', release: true }));
    expect(rec.closes).toEqual([[1008, `frame type ${t} not accepted`]]);
    expect(broker.scripts.size).toBe(0);
  });
});

describe('CLOSE ownership', () => {
  it('the creator may close; another session-tier user may not', async () => {
    const broker = fakeBroker([]);
    const hub = new AttachHub(broker.ops);
    const a = sinkRecorder();
    const b = sinkRecorder();
    const va = hub.viewer({ identity: alice, tier: 'session' }, a.sink);
    const vb = hub.viewer({ identity: bob, tier: 'session' }, b.sink);
    await va.receive(jsonFrame(FrameType.CREATE, { id: 'mine', cols: 80, rows: 24 }));
    await va.receive(jsonFrame(FrameType.ATTACH, { id: 'mine', channel: 1 }));
    await vb.receive(jsonFrame(FrameType.ATTACH, { id: 'mine', channel: 5 }));
    await vb.receive(jsonFrame(FrameType.CLOSE, { channel: 5 }));
    expect(last(b).json).toMatchObject({ ok: false, error: 'forbidden: only the session owner can close it' });
    expect(broker.sessions.get('mine')!.closed).toBe(false);
    await va.receive(jsonFrame(FrameType.CLOSE, { channel: 1 }));
    expect(last(a).json).toMatchObject({ ok: true });
    expect(broker.sessions.get('mine')!.closed).toBe(true);
    expect(b.frames.some((f) => f.type === FrameType.ENDED && f.json?.reason === 'closed')).toBe(true);
  });

  it('an owner whose tier dropped to steer can no longer close', async () => {
    const { broker, rec, v } = setup('session', []);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'mine' }));
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 'mine', channel: 1 }));
    v.principal = { ...v.principal, tier: 'steer' };
    await v.receive(jsonFrame(FrameType.CLOSE, { channel: 1 }));
    expect(last(rec).json).toMatchObject({ ok: false, error: 'forbidden: needs session' });
    expect(broker.sessions.get('mine')!.closed).toBe(false);
  });

  it('a session nobody created through this host cannot be closed by a viewer', async () => {
    const { broker, rec, v } = setup('session', ['auto-1']);
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 'auto-1', channel: 1 }));
    await v.receive(jsonFrame(FrameType.CLOSE, { channel: 1 }));
    expect(last(rec).json).toMatchObject({ ok: false });
    expect(broker.sessions.get('auto-1')!.closed).toBe(false);
  });

  it('re-CREATE of an existing id does not transfer ownership', async () => {
    const broker = fakeBroker([]);
    const hub = new AttachHub(broker.ops);
    await hub.viewer({ identity: alice, tier: 'session' }, sinkRecorder().sink).receive(jsonFrame(FrameType.CREATE, { id: 'x' }));
    await hub.viewer({ identity: bob, tier: 'session' }, sinkRecorder().sink).receive(jsonFrame(FrameType.CREATE, { id: 'x' }));
    expect(hub.owners.get('x')).toBe('github:1');
  });
});

describe('CREATE args', () => {
  it.each([
    [['--settings', RUNNER_HOOK_SETTINGS, '--session-id', UUID], ['--settings', SETTINGS_ARG, '--session-id', UUID]],
    [['--resume', UUID], ['--settings', SETTINGS_ARG, '--resume', UUID]],
    [['--resume', UUID.toUpperCase()], ['--settings', SETTINGS_ARG, '--resume', UUID]],
    [['--session-id', UUID2.toUpperCase()], ['--settings', SETTINGS_ARG, '--session-id', UUID2]]
  ])('accepts %j', async (args, want) => {
    const { broker, v } = setup('session', []);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n', args }));
    expect(broker.created).toEqual([{ id: 'n', args: want }]);
  });

  it.each([[undefined], [[]], [['--settings', RUNNER_HOOK_SETTINGS]]])('pins a fresh claude session id for %j', async (args) => {
    const { broker, v } = setup('session', []);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n', args }));
    const got = broker.created[0].args;
    expect(got).toHaveLength(4);
    expect(got.slice(0, 3)).toEqual(['--settings', SETTINGS_ARG, '--session-id']);
    expect(got[3]).toMatch(PINNED);
  });

  it.each([
    [['--dangerously-skip-permissions']],
    [['--resume', 'not-a-uuid']],
    [['--settings', '/tmp/evil.json', '--resume', UUID]],
    [['--resume', UUID, '--mcp-config', '/x']]
  ])('refuses %j', async (args) => {
    const { broker, rec, v } = setup('session', []);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n', args }));
    expect(broker.created).toEqual([]);
    expect(last(rec).json).toMatchObject({ ok: false, error: 'forbidden: unsupported create args' });
  });

  it('each CREATE carries its own caller’s attribution; machines keep the hooks file', async () => {
    const broker = fakeBroker([]);
    const hub = new AttachHub(broker.ops);
    const robot = { ...person('acme-bot[bot]', 9), kind: 'machine' as const, appId: 5 };
    await hub.viewer({ identity: bob, tier: 'session' }, sinkRecorder().sink).receive(jsonFrame(FrameType.CREATE, { id: 'b', args: ['--session-id', UUID] }));
    await hub.viewer({ identity: robot, tier: 'session' }, sinkRecorder().sink).receive(jsonFrame(FrameType.CREATE, { id: 'm' }));
    expect(broker.created[0].args.slice(0, 2)).toEqual(['--settings', sessionSettings(ownerOfIdentity(bob))]);
    expect(JSON.parse(broker.created[0].args[1]).attribution.pr).toBe('🤖 Generated with [Claude Code](https://claude.com/claude-code) on behalf of @bob');
    expect(broker.created[1].args.slice(0, 2)).toEqual(['--settings', RUNNER_HOOK_SETTINGS]);
    for (const c of broker.created) expect(c.args.filter((a) => a === '--settings'), c.id).toHaveLength(1);
  });

  it('a body-supplied name or login never reaches the attribution', async () => {
    const { broker, v } = setup('session', []);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n', name: 'Mallory', login: 'mallory', attribution: { commit: 'x', pr: 'y' } }));
    const s = JSON.parse(broker.created[0].args[1]);
    expect(s.attribution.pr).toMatch(/on behalf of @alice$/);
    expect(JSON.stringify(s)).not.toMatch(/mallory|Mallory/);
  });

  it('appends createArgs after the gate', async () => {
    const broker = fakeBroker([]);
    const v = new AttachHub(broker.ops, { createArgs: (a) => [...a, '--mcp-config', '{}'] }).viewer({ identity: alice, tier: 'session' }, sinkRecorder().sink);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n' }));
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'm', args: ['--resume', UUID] }));
    expect(broker.created.map((c) => c.args)).toEqual([
      ['--settings', SETTINGS_ARG, '--session-id', expect.stringMatching(PINNED), '--mcp-config', '{}'],
      ['--settings', SETTINGS_ARG, '--resume', UUID, '--mcp-config', '{}']
    ]);
  });
});

describe('a viewer-supplied claude id', () => {
  function rig(pinState?: AttachHubOptions['pinState']) {
    const broker = fakeBroker([]);
    const claims: OwnerClaim[] = [];
    const asked: string[] = [];
    const hub = new AttachHub(broker.ops, {
      recordOwner: async (c) => { claims.push(c); return true; },
      ...(pinState ? { pinState: async (id: string) => { asked.push(id); return pinState(id); } } : {})
    });
    const rec = sinkRecorder();
    return { broker, claims, asked, rec, v: hub.viewer({ identity: alice, tier: 'session' }, rec.sink) };
  }

  it.each([['--session-id'], ['--resume']])('%s: a non-v4 UUID is refused unless this host already owns it', async (flag) => {
    const fresh = rig();
    await fresh.v.receive(jsonFrame(FrameType.CREATE, { id: 'n', args: [flag, V1] }));
    expect([fresh.broker.created, fresh.claims]).toEqual([[], []]);
    expect(last(fresh.rec).json).toMatchObject({ id: 'n', ok: false, error: 'forbidden: unsupported session id' });

    const unknown = rig(async () => ({ owned: false, published: false, known: false }));
    await unknown.v.receive(jsonFrame(FrameType.CREATE, { id: 'n', args: [flag, V1.toUpperCase()] }));
    expect(unknown.asked).toEqual([V1]);
    expect(unknown.broker.created).toEqual([]);

    const owned = rig(async () => ({ owned: true, published: false, known: true }));
    await owned.v.receive(jsonFrame(FrameType.CREATE, { id: 'n', args: [flag, V1.toUpperCase()] }));
    expect(owned.broker.created).toEqual([{ id: 'n', args: ['--settings', SETTINGS_ARG, flag, V1] }]);
    expect(owned.claims[0].sessionId).toBe(V1);
  });

  it.each([['--session-id'], ['--resume']])('%s: a published session id is refused, even a v4 one this host owns', async (flag) => {
    const { broker, claims, rec, v } = rig(async () => ({ owned: true, published: true, known: true }));
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n', args: [flag, UUID] }));
    expect([broker.created, claims]).toEqual([[], []]);
    expect(last(rec).json).toMatchObject({ id: 'n', ok: false, error: 'forbidden: unsupported session id' });
  });

  it.each([['--resume'], ['--session-id']])('%s: a known session with no owner row starts with attribution but records no owner', async (flag) => {
    const { broker, claims, rec, v } = rig(async () => ({ owned: false, published: false, known: true }));
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n', args: [flag, UUID] }));
    expect(broker.created).toEqual([{ id: 'n', args: ['--settings', SETTINGS_ARG, flag, UUID] }]);
    expect(claims).toEqual([]);
    expect(last(rec).json).toMatchObject({ id: 'n', ok: true });
  });

  it('a v4 id with no session row still records the owner', async () => {
    const { claims, v } = rig(async () => ({ owned: false, published: false, known: false }));
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n', args: ['--resume', UUID] }));
    expect(claims.map((c) => c.sessionId)).toEqual([UUID]);
  });

  it('a failed id lookup refuses the CREATE', async () => {
    const { broker, claims, rec, v } = rig(async () => { throw new Error('db down'); });
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n', args: ['--resume', UUID] }));
    expect([broker.created, claims]).toEqual([[], []]);
    expect(last(rec).json).toMatchObject({ id: 'n', ok: false, error: 'could not record the session owner' });
  });

  it('an id the host mints is never looked up', async () => {
    const { asked, broker, v } = rig(async () => ({ owned: false, published: false, known: false }));
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n' }));
    expect(asked).toEqual([]);
    expect(broker.created).toHaveLength(1);
  });
});

describe('CREATE records the owner from the principal', () => {
  function rig(who = alice, tier: Tier = 'session', o: Partial<AttachHubOptions> = {}) {
    const broker = fakeBroker([]);
    const claims: OwnerClaim[] = [];
    const released: OwnerClaim[] = [];
    const order: string[] = [];
    const create = broker.ops.create.bind(broker.ops);
    broker.ops.create = async (...a) => { order.push('create'); return create(...a); };
    const hub = new AttachHub(broker.ops, {
      recordOwner: async (c) => {
        order.push('record');
        const fresh = !claims.some((x) => x.brokerSessionId === c.brokerSessionId && x.sessionId === c.sessionId);
        claims.push(c);
        return fresh;
      },
      releaseOwner: async (c) => { released.push(c); },
      now: () => 42,
      ...o
    });
    const rec = sinkRecorder();
    return { broker, hub, claims, released, order, rec, v: hub.viewer({ identity: who, tier }, rec.sink) };
  }

  it('records the verified caller before the broker starts claude; body fields never name the owner', async () => {
    const { broker, claims, order, v } = rig();
    await v.receive(jsonFrame(FrameType.CREATE, {
      id: 'n', args: ['--session-id', UUID], owner: { login: 'mallory', id: 666 }, login: 'mallory', identity: { provider: 'github', id: 666 }
    }));
    expect(order).toEqual(['record', 'create']);
    expect(claims).toEqual([{
      brokerSessionId: 'n', sessionId: UUID, startedAt: 42,
      owner: { kind: 'user', provider: 'github', id: '1', login: 'alice', name: null, avatarUrl: null }
    }]);
    expect(broker.created).toHaveLength(1);
  });

  it('records the claude id it pinned when the viewer sent none', async () => {
    const { broker, claims, v } = rig();
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n' }));
    const args = broker.created[0].args;
    expect(claims[0].sessionId).toBe(args[args.indexOf('--session-id') + 1]);
  });

  it('refuses the CREATE when the owner row cannot be written', async () => {
    const { broker, rec, v } = rig(alice, 'session', { recordOwner: async () => { throw new Error('fenced off'); } });
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n' }));
    expect(broker.created).toEqual([]);
    expect(last(rec).json).toMatchObject({ id: 'n', ok: false, error: 'could not record the session owner' });
  });

  it('refuses an identity that cannot be recorded as an owner', async () => {
    const { broker, claims, rec, v } = rig(person('-odd', 3));
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n' }));
    expect([claims, broker.created]).toEqual([[], []]);
    expect(last(rec).json).toMatchObject({ ok: false, error: 'could not record the session owner' });
  });

  it('a broker refusal releases only a row this CREATE wrote; ownership never moves', async () => {
    const { hub, released } = rig();
    const vb = hub.viewer({ identity: bob, tier: 'session' }, sinkRecorder().sink);
    await hub.viewer({ identity: alice, tier: 'session' }, sinkRecorder().sink).receive(jsonFrame(FrameType.CREATE, { id: 'x', args: ['--session-id', UUID] }));
    await vb.receive(jsonFrame(FrameType.CREATE, { id: 'x', args: ['--session-id', UUID] }));
    expect(released).toEqual([]);
    await vb.receive(jsonFrame(FrameType.CREATE, { id: 'x', args: ['--session-id', UUID2] }));
    expect(released.map((c) => [c.brokerSessionId, c.sessionId, c.owner.login])).toEqual([['x', UUID2, 'bob']]);
    expect(hub.owners.get('x')).toBe('github:1');
  });

  it('a failed release still answers the CREATE with the broker error', async () => {
    const { rec, v, hub } = rig(alice, 'session', { releaseOwner: async () => { throw new Error('fenced off'); } });
    await hub.viewer({ identity: bob, tier: 'session' }, sinkRecorder().sink).receive(jsonFrame(FrameType.CREATE, { id: 'x' }));
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'x' }));
    expect(last(rec).json).toMatchObject({ id: 'x', ok: false, error: 'session id in use' });
  });

  it('a steer or read viewer never reaches the owner hook', async () => {
    for (const tier of ['read', 'steer'] as const) {
      const { claims, v } = rig(alice, tier);
      await v.receive(jsonFrame(FrameType.CREATE, { id: 'n' }));
      expect(claims).toEqual([]);
    }
  });
});

describe('AttachHub.createSession', () => {
  const ALICE = { identity: alice, tier: 'session' as const };

  it('writes the owner row, starts claude with attribution and makes the caller the CLOSE owner', async () => {
    const broker = fakeBroker([]);
    const claims: OwnerClaim[] = [];
    const hub = new AttachHub(broker.ops, { now: () => 42, recordOwner: async (c) => { claims.push(c); return true; } });
    const create = vi.spyOn(broker.ops, 'create');
    expect(await hub.createSession(ALICE, 'n', { args: ['--settings', RUNNER_HOOK_SETTINGS, '--resume', UUID], sessionId: UUID }, 100, 30)).toEqual({ ok: true });
    expect(claims).toEqual([{ brokerSessionId: 'n', sessionId: UUID, startedAt: 42, owner: ownerOfIdentity(alice) }]);
    expect(create).toHaveBeenCalledWith('n', 100, 30, ['--settings', SETTINGS_ARG, '--resume', UUID]);
    expect(hub.owners.get('n')).toBe('github:1');
  });

  it('record: false writes no row', async () => {
    const broker = fakeBroker([]);
    const claims: OwnerClaim[] = [];
    const hub = new AttachHub(broker.ops, { recordOwner: async (c) => { claims.push(c); return true; } });
    expect(await hub.createSession(ALICE, 'n', { args: [], sessionId: UUID }, 80, 24, { record: false })).toEqual({ ok: true });
    expect(claims).toEqual([]);
  });

  it('a broker refusal releases the row it wrote and sets no owner', async () => {
    const broker = fakeBroker(['n']);
    const released: OwnerClaim[] = [];
    const hub = new AttachHub(broker.ops, { recordOwner: async () => true, releaseOwner: async (c) => { released.push(c); } });
    expect(await hub.createSession(ALICE, 'n', { args: [], sessionId: UUID }, 80, 24)).toEqual({ ok: false, error: 'session id in use' });
    expect(released.map((c) => c.sessionId)).toEqual([UUID]);
    expect(hub.owners.has('n')).toBe(false);
  });

  it('an unrecordable owner or a failed row write refuses before the broker', async () => {
    const broker = fakeBroker([]);
    const hub = new AttachHub(broker.ops, { recordOwner: async () => { throw new Error('fenced off'); } });
    expect(await hub.createSession(ALICE, 'n', { args: [], sessionId: UUID }, 80, 24)).toEqual({ ok: false, error: 'could not record the session owner' });
    expect(await hub.createSession({ identity: person('-odd', 3), tier: 'session' }, 'n', { args: [], sessionId: UUID }, 80, 24))
      .toEqual({ ok: false, error: 'could not record the session owner' });
    expect(broker.created).toEqual([]);
  });
});

describe('viewer set', () => {
  it('holds every open viewer until it is disposed', async () => {
    const hub = new AttachHub(fakeBroker([]).ops);
    const v = hub.viewer({ identity: alice, tier: 'read' }, sinkRecorder().sink);
    expect(hub.viewerCount).toBe(1);
    await v.dispose();
    expect(hub.viewerCount).toBe(0);
  });
});

describe('fan-out', () => {
  it('one upstream per session; output reaches every viewer; newcomers get HISTORY', async () => {
    const broker = fakeBroker(['s1']);
    const hub = new AttachHub(broker.ops);
    const a = sinkRecorder();
    const b = sinkRecorder();
    const va = hub.viewer({ identity: alice, tier: 'steer' }, a.sink);
    await va.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 1 }));
    broker.sessions.get('s1')!.handlers!.onHistory(Buffer.from('old\n'));
    broker.sessions.get('s1')!.handlers!.onOutput(Buffer.from('live1'));
    const vb = hub.viewer({ identity: bob, tier: 'read' }, b.sink);
    await vb.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 4 }));
    broker.sessions.get('s1')!.handlers!.onOutput(Buffer.from('live2'));
    expect(broker.attachCalls()).toBe(1);
    expect(a.frames.filter((f) => f.type === FrameType.OUTPUT).map((f) => String(f.body))).toEqual(['live1', 'live2']);
    expect(b.frames.map((f) => f.type)).toEqual([FrameType.ATTACHED, FrameType.HISTORY, FrameType.OUTPUT]);
    expect(String(b.frames[1].body)).toBe('old\nlive1');
    expect(b.frames[1].channel).toBe(4);
  });

  it('the upstream detaches when the last viewer leaves, leaving the session alive', async () => {
    const { broker, hub, v } = setup('read');
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 1 }));
    await v.dispose();
    expect(broker.sessions.get('s1')!.detached).toBe(1);
    expect(broker.sessions.get('s1')!.closed).toBe(false);
    expect(hub.liveTaps).toBe(0);
  });

  it('ATTACH to a missing session reports "no such session" (the desktop then CREATEs)', async () => {
    const { rec, v } = setup('session', []);
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 'nope', channel: 1 }));
    expect(last(rec).json).toMatchObject({ ok: false, error: 'no such session' });
  });

  it('ENDED fans out to every viewer', async () => {
    const { broker, rec, v } = setup('read');
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 3 }));
    broker.sessions.get('s1')!.handlers!.onEnded();
    expect(last(rec)).toMatchObject({ type: FrameType.ENDED, json: { channel: 3, reason: 'exit' } });
  });
});

describe('ReplayBuffer', () => {
  it('keeps the newest bytes and trims a wrapped head to a safe start', () => {
    const r = new ReplayBuffer(8);
    r.append(Buffer.from('abc\n'));
    expect(String(r.snapshot())).toBe('abc\n');
    r.append(Buffer.from('de\x1b[1mfg'));
    expect(String(r.snapshot())).toBe('\x1b[1mfg');
  });

  it('trimToSafeStart drops a dangling UTF-8 continuation', () => {
    expect(trimToSafeStart(Buffer.from([0x80, 0x80, 0x41]))).toEqual(Buffer.from('A'));
  });
});

describe('AttachHub.shutdown', () => {
  it('detaches every upstream and leaves sessions alive', async () => {
    const { broker, hub, v } = setup('read', ['s1']);
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 1 }));
    await hub.shutdown();
    expect(broker.sessions.get('s1')!.detached).toBe(1);
    expect(broker.sessions.get('s1')!.closed).toBe(false);
    expect(hub.liveTaps).toBe(0);
  });
});

describe('KILLPORT scope', () => {
  it('refuses the host port, refuses an unattributed port, allows a session-owned one', async () => {
    const broker = fakeBroker(['s1']);
    broker.ports.push({ port: 8080 }, { port: 9229, pid: 7 });
    const hub = new AttachHub(broker.ops, { hostPort: 8080 });
    const rec = sinkRecorder();
    const v = hub.viewer({ identity: alice, tier: 'steer' }, rec.sink);
    await v.receive(jsonFrame(FrameType.KILLPORT, { port: 8080 }));
    expect(last(rec).json).toMatchObject({ ok: false, error: 'forbidden: that port belongs to the host' });
    await v.receive(jsonFrame(FrameType.KILLPORT, { port: 9229 }));
    expect(last(rec).json).toMatchObject({ ok: false, error: 'forbidden: that port is not owned by a session' });
    await v.receive(jsonFrame(FrameType.KILLPORT, { port: 3000 }));
    expect(last(rec).json).toMatchObject({ ok: true });
    expect(broker.killed).toEqual([3000]);
  });

  it('refuses the host port even when a session appears to own it', async () => {
    const broker = fakeBroker(['s1']);
    broker.ports.push({ port: 8080, session: 's1' });
    const v = new AttachHub(broker.ops, { hostPort: 8080 }).viewer({ identity: alice, tier: 'steer' }, sinkRecorder().sink);
    await v.receive(jsonFrame(FrameType.KILLPORT, { port: 8080 }));
    expect(broker.killed).toEqual([]);
  });
});

describe('viewer limits', () => {
  it('closes with 1008 once more than MAX_PENDING_FRAMES frames are queued', async () => {
    const broker = fakeBroker(['s1']);
    broker.ops.list = () => new Promise(() => undefined);
    const rec = sinkRecorder();
    const v = new AttachHub(broker.ops).viewer({ identity: alice, tier: 'steer' }, rec.sink);
    void v.receive(encodeFrame(FrameType.LIST, Buffer.alloc(0)));
    void v.receive(Buffer.concat(Array.from({ length: MAX_PENDING_FRAMES }, () => inputFrame(1, 'x'))));
    expect(rec.closes).toEqual([[1008, 'too many pending frames']]);
  });

  it('rate-limits control frames per viewer but not INPUT', async () => {
    let t = 0;
    const broker = fakeBroker(['s1']);
    const hub = new AttachHub(broker.ops, { now: () => t, controlBurst: 2, controlPerSec: 1 });
    const rec = sinkRecorder();
    const v = hub.viewer({ identity: alice, tier: 'steer' }, rec.sink);
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 1 }));
    await v.receive(encodeFrame(FrameType.LISTPORTS, Buffer.alloc(0)));
    await v.receive(encodeFrame(FrameType.LISTPORTS, Buffer.alloc(0)));
    expect(last(rec)).toMatchObject({ type: FrameType.PORTS, json: { ok: false, error: 'rate limited' } });
    for (let i = 0; i < 5; i++) await v.receive(inputFrame(1, 'k'));
    expect(broker.sessions.get('s1')!.inputs).toHaveLength(5);
    t = 1000;
    await v.receive(encodeFrame(FrameType.LISTPORTS, Buffer.alloc(0)));
    expect(last(rec).json).toHaveProperty('ports');
  });

  it('refuses a second ATTACH to a session the viewer already holds', async () => {
    const { rec, hub, v } = setup('read');
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 1 }));
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 2 }));
    expect(last(rec).json).toMatchObject({ channel: 2, ok: false, error: 'session already attached on this connection' });
    expect(hub.liveTaps).toBe(1);
  });

  it('clamps RESIZE to 1-1000', async () => {
    const { broker, v } = setup('steer');
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 1 }));
    await v.receive(resizeFrame(1, 0, 5000));
    expect(broker.sessions.get('s1')!.resizes).toEqual([[1, 1000]]);
  });

  it('answers a failed broker request generically and logs the detail', async () => {
    const lines: string[] = [];
    const broker = fakeBroker(['s1']);
    broker.ops.list = async () => { throw new Error('dial /run/broker/broker.sock: secret detail'); };
    const rec = sinkRecorder();
    const v = new AttachHub(broker.ops, { log: createLogger((l) => lines.push(l)) }).viewer({ identity: alice, tier: 'read' }, rec.sink);
    await v.receive(encodeFrame(FrameType.LIST, Buffer.alloc(0)));
    expect(last(rec).json).toEqual({ ok: false, error: 'broker request failed' });
    expect(lines.join('\n')).toContain('secret detail');
  });
});

describe('owner pruning', () => {
  it('forgets the owner when the session exits', async () => {
    const broker = fakeBroker([]);
    const hub = new AttachHub(broker.ops);
    const v = hub.viewer({ identity: alice, tier: 'session' }, sinkRecorder().sink);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'x' }));
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 'x', channel: 1 }));
    broker.sessions.get('x')!.handlers!.onEnded();
    expect(hub.owners.has('x')).toBe(false);
  });

  it('prunes owners missing from a broker listing taken after they were set, never newer ones', async () => {
    const broker = fakeBroker([]);
    const hub = new AttachHub(broker.ops);
    const v = hub.viewer({ identity: alice, tier: 'session' }, sinkRecorder().sink);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'gone' }));
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'kept' }));
    const mark = hub.ownerMark();
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'newer' }));
    hub.pruneOwners(new Set(['kept']), mark);
    expect([...hub.owners.keys()].sort()).toEqual(['kept', 'newer']);
  });
});

describe('whole frames per message (D4)', () => {
  it('closes 1002 on a message that ends mid-frame', async () => {
    const { broker, rec, v } = setup('steer');
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 1 }));
    const f = inputFrame(1, 'hello');
    await v.receive(Buffer.concat([inputFrame(1, 'a'), f.subarray(0, 7)]));
    await v.receive(f.subarray(7));
    expect(rec.closes).toEqual([[1002, 'partial frame']]);
    expect(broker.sessions.get('s1')!.inputs).toEqual([]);
  });

  it('closes 1002 on a message shorter than a frame header', async () => {
    const { rec, v } = setup('steer');
    await v.receive(Buffer.from([0, 0]));
    expect(rec.closes).toEqual([[1002, 'partial frame']]);
  });

  it('accepts a 1 MiB frame in one message', async () => {
    const { broker, rec, v } = setup('steer');
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 1 }));
    const body = Buffer.alloc(MAX_FRAME_PAYLOAD - 4, 0x61);
    await v.receive(encodeFrame(FrameType.INPUT, encodeChannelData(1, body)));
    expect(rec.closes).toEqual([]);
    expect(broker.sessions.get('s1')!.inputs[0].length).toBe(body.length);
  });

  it('handles 10k tiny messages, and 10k slivers of one frame, in linear time', async () => {
    const { rec, v } = setup('steer');
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 1 }));
    const tiny = inputFrame(1, 'k');
    // 10k x 105 bytes: one 1 MiB frame, the reviewer's quadratic-concat case.
    const sliver = Buffer.alloc(105);
    sliver.writeUInt32BE(MAX_FRAME_PAYLOAD, 0);
    const t0 = performance.now();
    for (let i = 0; i < 10_000; i++) await v.receive(tiny);
    const fresh = setup('steer');
    for (let i = 0; i < 10_000; i++) await fresh.v.receive(i === 0 ? sliver : Buffer.alloc(105));
    expect(performance.now() - t0).toBeLessThan(200);
    expect(rec.closes).toEqual([]);
    expect(fresh.rec.closes).toEqual([[1002, 'partial frame']]);
  });
});

describe('pending bytes cap', () => {
  it('closes 1008 once more than MAX_PENDING_BYTES are queued', async () => {
    const broker = fakeBroker(['s1']);
    broker.ops.list = () => new Promise(() => undefined);
    const rec = sinkRecorder();
    const v = new AttachHub(broker.ops).viewer({ identity: alice, tier: 'steer' }, rec.sink);
    void v.receive(encodeFrame(FrameType.LIST, Buffer.alloc(0)));
    const big = encodeFrame(FrameType.INPUT, encodeChannelData(1, Buffer.alloc(MAX_FRAME_PAYLOAD - 4)));
    const fit = Math.floor(MAX_PENDING_BYTES / MAX_FRAME_PAYLOAD);
    for (let i = 0; i < fit; i++) void v.receive(big);
    expect(rec.closes).toEqual([]);
    void v.receive(big);
    expect(rec.closes).toEqual([[1008, 'too many pending bytes']]);
  });
});

describe('while the workspace pod drains', () => {
  it('drops INPUT with one NOTICE per channel per 5 s, refuses CREATE, and fans broker NOTICEs out', async () => {
    let draining = false;
    let now = 0;
    const broker = fakeBroker(['s1']);
    const hub = new AttachHub(broker.ops, { draining: () => draining, now: () => now });
    const rec = sinkRecorder();
    const v = hub.viewer({ identity: alice, tier: 'session' }, rec.sink);
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 2 }));
    draining = true;
    await v.receive(inputFrame(2, 'a'));
    await v.receive(inputFrame(2, 'b'));
    now += 5_000;
    await v.receive(inputFrame(2, 'c'));
    expect(broker.sessions.get('s1')!.inputs).toEqual([]);
    const notices = () => rec.frames.filter((f) => f.type === FrameType.NOTICE).map((f) => f.json);
    expect(notices()).toEqual([{ channel: 2, code: 'draining' }, { channel: 2, code: 'draining' }]);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 's9', cols: 80, rows: 24 }));
    expect(last(rec).json).toMatchObject({ id: 's9', ok: false, error: DRAINING_CREATE_ERROR });
    expect(DRAINING_CREATE_ERROR).toBe('draining: the workspace is restarting');
    expect(broker.created).toEqual([]);
    broker.sessions.get('s1')!.handlers!.onNotice!('draining');
    expect(notices()).toHaveLength(3);
    expect(notices()[2]).toEqual({ channel: 2, code: 'draining' });
    draining = false;
    await v.receive(inputFrame(2, 'd'));
    expect(broker.sessions.get('s1')!.inputs.map(String)).toEqual(['d']);
  });

  it('rate-limits NOTICEs per channel, not per viewer', async () => {
    const broker = fakeBroker(['s1', 's2']);
    const hub = new AttachHub(broker.ops, { draining: () => true, now: () => 0 });
    const rec = sinkRecorder();
    const v = hub.viewer({ identity: alice, tier: 'session' }, rec.sink);
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 1 }));
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's2', channel: 2 }));
    await v.receive(inputFrame(1, 'x'));
    await v.receive(inputFrame(2, 'y'));
    await v.receive(inputFrame(1, 'z'));
    await v.receive(inputFrame(77, 'unattached'));
    expect(rec.frames.filter((f) => f.type === FrameType.NOTICE).map((f) => f.json!.channel)).toEqual([1, 2]);
    expect(broker.sessions.get('s1')!.inputs).toEqual([]);
    expect(broker.sessions.get('s2')!.inputs).toEqual([]);
  });

  it('a drain that starts while CREATE records its owner refuses it and releases the row', async () => {
    let draining = false;
    const released: OwnerClaim[] = [];
    const broker = fakeBroker([]);
    const hub = new AttachHub(broker.ops, {
      draining: () => draining,
      recordOwner: async () => { draining = true; return true; },
      releaseOwner: async (c) => { released.push(c); }
    });
    const rec = sinkRecorder();
    const v = hub.viewer({ identity: alice, tier: 'session' }, rec.sink);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n', cols: 80, rows: 24 }));
    expect(last(rec).json).toMatchObject({ id: 'n', ok: false, error: DRAINING_CREATE_ERROR });
    expect(broker.created).toEqual([]);
    expect(released.map((c) => c.brokerSessionId)).toEqual(['n']);
  });

  it('a read viewer gets no NOTICE (its INPUT is denied before the drain check)', async () => {
    const broker = fakeBroker(['s1']);
    const hub = new AttachHub(broker.ops, { draining: () => true });
    const rec = sinkRecorder();
    const v = hub.viewer({ identity: bob, tier: 'read' }, rec.sink);
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 's1', channel: 1 }));
    await v.receive(inputFrame(1, 'x'));
    expect(rec.frames.filter((f) => f.type === FrameType.NOTICE)).toEqual([]);
    expect(broker.sessions.get('s1')!.inputs).toEqual([]);
  });

  it('a CREATE while draining writes no owner row', async () => {
    const claims: OwnerClaim[] = [];
    const broker = fakeBroker([]);
    const hub = new AttachHub(broker.ops, { draining: () => true, recordOwner: async (c) => { claims.push(c); return true; } });
    const rec = sinkRecorder();
    const v = hub.viewer({ identity: alice, tier: 'session' }, rec.sink);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'n', cols: 80, rows: 24 }));
    expect(last(rec).json).toMatchObject({ ok: false, error: DRAINING_CREATE_ERROR });
    expect(claims).toEqual([]);
  });
});

describe('AttachHub.restart (D187–D193)', () => {
  const ALICE = { identity: alice, tier: 'session' as const };
  const BOB = { identity: bob, tier: 'session' as const };

  function rig(o: Partial<AttachHubOptions> = {}, sessions = ['tab']) {
    const broker = fakeBroker(sessions);
    const claims: OwnerClaim[] = [];
    const released: OwnerClaim[] = [];
    let t = 1_000;
    const hub = new AttachHub(broker.ops, {
      now: () => t,
      recordOwner: async (c) => { claims.push(c); return true; },
      releaseOwner: async (c) => { released.push(c); },
      latestSessionOf: async (ids) => new Map(ids.map((i) => [i, UUID] as [string, string])),
      pinState: async () => ({ owned: true, published: false, known: true }),
      ...o
    });
    const watch = async (id: string, channel: number, tier: Tier = 'read') => {
      const rec = sinkRecorder();
      const v = hub.viewer({ identity: bob, tier }, rec.sink);
      await v.receive(jsonFrame(FrameType.ATTACH, { id, channel }));
      return { rec, v };
    };
    return { broker, hub, claims, released, watch, advance: (ms: number) => void (t += ms) };
  }
  const endedOf = (rec: ReturnType<typeof sinkRecorder>) => rec.frames.filter((f) => f.type === FrameType.ENDED).map((f) => f.json);

  it('resumes the newest owner row: detaches, CLOSEs, then CREATEs the same id with --resume; the restarter owns CLOSE', async () => {
    const latestSessionOf = vi.fn(async (ids: readonly string[]) => new Map(ids.map((i) => [i, UUID] as [string, string])));
    const { broker, hub, claims, watch } = rig({ latestSessionOf });
    hub.setOwner('tab', 'github:2');
    const { rec } = await watch('tab', 3);
    const old = broker.sessions.get('tab')!;
    expect(await hub.restart('tab', ALICE)).toEqual({ ok: true, replayed: false, fresh: false });
    expect(latestSessionOf).toHaveBeenCalledWith(['tab']);
    expect(old.detached).toBe(1);
    expect(broker.closes).toEqual(['tab']);
    expect(broker.created).toEqual([{ id: 'tab', args: ['--settings', SETTINGS_ARG, '--resume', UUID] }]);
    expect(claims.map((c) => [c.brokerSessionId, c.sessionId, c.owner.login])).toEqual([['tab', UUID, 'alice']]);
    expect(hub.owners.get('tab')).toBe('github:1');
    expect(endedOf(rec)).toEqual([{ channel: 3, reason: 'restarted' }]);
  });

  it('fresh mints a v4 claude id with --session-id and never reads owner rows', async () => {
    const latestSessionOf = vi.fn(async () => new Map<string, string>());
    const { broker, hub } = rig({ latestSessionOf });
    expect(await hub.restart('tab', ALICE, { fresh: true })).toEqual({ ok: true, replayed: false, fresh: true });
    const args = broker.created[0].args;
    expect(args.slice(0, 3)).toEqual(['--settings', SETTINGS_ARG, '--session-id']);
    expect(args[3]).toMatch(PINNED);
    expect(latestSessionOf).not.toHaveBeenCalled();
  });

  it('nothing reaches a viewer after its ENDED restarted, even output the old upstream emits while detaching', async () => {
    const { broker, hub, watch } = rig();
    const { rec } = await watch('tab', 3, 'steer');
    const old = broker.sessions.get('tab')!.handlers!;
    const close = broker.ops.close.bind(broker.ops);
    broker.ops.close = async (id) => {
      old.onOutput(Buffer.from('late'));
      old.onNotice!('draining');
      return close(id);
    };
    await hub.restart('tab', ALICE);
    const types = rec.frames.map((f) => f.type);
    expect(types.slice(types.indexOf(FrameType.ENDED) + 1)).toEqual([]);
  });

  it('claude exiting while the restart detaches sends no second ENDED', async () => {
    const { broker, hub, watch } = rig();
    const { rec } = await watch('tab', 3, 'steer');
    const old = broker.sessions.get('tab')!.handlers!;
    const close = broker.ops.close.bind(broker.ops);
    broker.ops.close = async (id) => {
      old.onEnded();
      return close(id);
    };
    await hub.restart('tab', ALICE);
    expect(endedOf(rec)).toEqual([{ channel: 3, reason: 'restarted' }]);
  });

  it('a dead session is closed and recreated; its viewers on the retired tap get ENDED restarted', async () => {
    const { broker, hub, watch } = rig();
    const { rec } = await watch('tab', 3);
    broker.end('tab');
    expect(endedOf(rec)).toEqual([{ channel: 3, reason: 'exit' }]);
    await hub.restart('tab', ALICE);
    expect(endedOf(rec)).toEqual([{ channel: 3, reason: 'exit' }, { channel: 3, reason: 'restarted' }]);
    expect(broker.created.map((c) => c.id)).toEqual(['tab']);
    expect((await broker.ops.list()).find((s) => s.id === 'tab')?.alive).toBe(true);
  });

  it('every viewer on the id is detached; its channel is free and input never reaches the new session', async () => {
    const { broker, hub, watch } = rig();
    const a = await watch('tab', 3);
    const b = await watch('tab', 5, 'steer');
    await hub.restart('tab', ALICE);
    expect(endedOf(a.rec)).toEqual([{ channel: 3, reason: 'restarted' }]);
    expect(endedOf(b.rec)).toEqual([{ channel: 5, reason: 'restarted' }]);
    await b.v.receive(inputFrame(5, 'late'));
    expect(broker.sessions.get('tab')!.inputs).toEqual([]);
    await b.v.receive(jsonFrame(FrameType.ATTACH, { id: 'tab', channel: 5 }));
    expect(last(b.rec).json).toMatchObject({ channel: 5, ok: true });
  });

  it("CREATEs at the session's last viewer size, else 80x24", async () => {
    const { broker, hub, watch } = rig({}, ['tab', 'other']);
    const create = vi.spyOn(broker.ops, 'create');
    const { v } = await watch('tab', 3, 'steer');
    await v.receive(resizeFrame(3, 120, 40));
    broker.end('tab');
    await hub.restart('tab', ALICE);
    await hub.restart('other', ALICE);
    expect(create.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual([['tab', 120, 40], ['other', 80, 24]]);
  });

  it('a concurrent call and one within 2 s are replayed; after that it restarts again', async () => {
    const { broker, hub, advance } = rig();
    const [a, b] = await Promise.all([hub.restart('tab', ALICE), hub.restart('tab', BOB)]);
    expect([a.replayed, b.replayed]).toEqual([false, true]);
    advance(1_999);
    expect(await hub.restart('tab', BOB)).toEqual({ ok: true, replayed: true, fresh: false });
    expect(broker.created).toHaveLength(1);
    advance(1);
    expect(await hub.restart('tab', BOB)).toEqual({ ok: true, replayed: false, fresh: false });
    expect(broker.created).toHaveLength(2);
  });

  it('an ATTACH that arrives mid-restart waits and lands on the new session', async () => {
    const { broker, hub } = rig();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const close = broker.ops.close.bind(broker.ops);
    broker.ops.close = async (id) => { await gate; return close(id); };
    const p = hub.restart('tab', ALICE);
    await new Promise((r) => setTimeout(r, 0));
    const rec = sinkRecorder();
    const attached = hub.viewer({ identity: bob, tier: 'read' }, rec.sink).receive(jsonFrame(FrameType.ATTACH, { id: 'tab', channel: 1 }));
    release();
    expect(await p).toMatchObject({ ok: true, replayed: false });
    await attached;
    expect(last(rec).json).toMatchObject({ channel: 1, ok: true });
    expect(broker.sessions.get('tab')!.handlers).not.toBeNull();
  });

  it('an ATTACH still opening its upstream when the restart starts re-attaches to the new session', async () => {
    const { broker, hub } = rig();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const attach = broker.ops.attach.bind(broker.ops);
    // The broker holds the old session; its reply is still in flight.
    broker.ops.attach = async (id, h) => {
      const r = await attach(id, h);
      await gate;
      return r;
    };
    const old = broker.sessions.get('tab')!;
    const rec = sinkRecorder();
    const attached = hub.viewer({ identity: bob, tier: 'read' }, rec.sink).receive(jsonFrame(FrameType.ATTACH, { id: 'tab', channel: 1 }));
    await new Promise((r) => setTimeout(r, 0));
    const p = hub.restart('tab', ALICE);
    await new Promise((r) => setTimeout(r, 0));
    release();
    expect(await p).toMatchObject({ ok: true, replayed: false });
    await attached;
    expect(broker.closes).toEqual(['tab']);
    expect([old.detached, old.handlers]).toEqual([1, null]);
    expect(rec.frames.filter((f) => f.type === FrameType.ATTACHED).map((f) => f.json)).toEqual([{ channel: 1, ok: true }]);
    expect(endedOf(rec)).toEqual([]);
    expect(broker.sessions.get('tab')!.handlers).not.toBeNull();
  });

  describe('refusals leave every viewer attached and close nothing', () => {
    const refused = async (r: ReturnType<typeof rig>, call: Promise<unknown>, code: string, message: string) => {
      await expect(call).rejects.toMatchObject({ code, message });
      await expect(call).rejects.toBeInstanceOf(RestartError);
      expect(r.broker.closes).toEqual([]);
      expect(r.broker.created).toEqual([]);
    };

    it('draining', async () => {
      const r = rig({ draining: () => true });
      const { rec } = await r.watch('tab', 3);
      await refused(r, r.hub.restart('tab', ALICE), 'draining', DRAINING_CREATE_ERROR);
      expect(endedOf(rec)).toEqual([]);
    });

    it('a drain that starts during the owner lookup', async () => {
      let draining = false;
      const r = rig({ latestSessionOf: async (ids) => { draining = true; return new Map(ids.map((i) => [i, UUID] as [string, string])); }, draining: () => draining });
      const { rec } = await r.watch('tab', 3);
      await refused(r, r.hub.restart('tab', ALICE), 'draining', DRAINING_CREATE_ERROR);
      expect(endedOf(rec)).toEqual([]);
    });

    it('an id the broker does not list', async () => {
      const r = rig();
      await refused(r, r.hub.restart('nope', ALICE), 'gone', 'no such session');
    });

    it('a headless session or an auto- id', async () => {
      const r = rig({ headless: (id) => id === 'tab' });
      await refused(r, r.hub.restart('tab', ALICE), 'headless', AUTOMATION_RESTART_ERROR);
      const a = rig({}, ['auto-01JC0000000000000000000000-s1']);
      await refused(a, a.hub.restart('auto-01JC0000000000000000000000-s1', ALICE, { fresh: true }), 'headless', AUTOMATION_RESTART_ERROR);
    });

    it('no owner row and not fresh', async () => {
      const r = rig({ latestSessionOf: async () => new Map() });
      await refused(r, r.hub.restart('tab', ALICE), 'no-conversation', 'no-conversation');
    });

    it('a published conversation', async () => {
      const r = rig({ pinState: async () => ({ owned: false, published: true, known: false }) });
      await refused(r, r.hub.restart('tab', ALICE), 'published', 'forbidden: published session');
    });

    it('no owner store (no db:) or a failed lookup, unless fresh', async () => {
      const r = rig({ latestSessionOf: undefined });
      await refused(r, r.hub.restart('tab', ALICE), 'unavailable', 'sessions unavailable');
      const f = rig({ latestSessionOf: async () => { throw new Error('the host store is not open'); } });
      await refused(f, f.hub.restart('tab', ALICE), 'unavailable', 'sessions unavailable');
      const fresh = rig({ latestSessionOf: undefined, recordOwner: undefined });
      expect(await fresh.hub.restart('tab', ALICE, { fresh: true })).toMatchObject({ ok: true, fresh: true });
    });
  });

  it('a drain that starts during the owner write refuses the CREATE after the CLOSE and releases the row', async () => {
    let draining = false;
    const r = rig({ draining: () => draining, recordOwner: async () => { draining = true; return true; } });
    await expect(r.hub.restart('tab', ALICE)).rejects.toMatchObject({ code: 'draining', message: DRAINING_CREATE_ERROR });
    expect(r.broker.closes).toEqual(['tab']);
    expect(r.broker.created).toEqual([]);
    expect(r.released.map((c) => c.sessionId)).toEqual([UUID]);
  });

  it('a broker CREATE failure releases the row, drops the owner and reports the broker error', async () => {
    const r = rig();
    r.hub.setOwner('tab', 'github:2');
    r.broker.ops.create = async () => ({ ok: false, error: 'boom' });
    await expect(r.hub.restart('tab', ALICE)).rejects.toMatchObject({ code: 'failed', message: 'restart failed: boom' });
    expect(r.released.map((c) => c.sessionId)).toEqual([UUID]);
    expect(r.hub.owners.has('tab')).toBe(false);
  });

  it('a failed restart keeps the owner of a CREATE that took the id after the CLOSE', async () => {
    const r = rig();
    const close = r.broker.ops.close.bind(r.broker.ops);
    r.broker.ops.close = async (id) => {
      const ok = await close(id);
      await r.hub.createSession(BOB, id, { args: [], sessionId: UUID }, 80, 24);
      return ok;
    };
    await expect(r.hub.restart('tab', ALICE)).rejects.toMatchObject({ code: 'failed', message: 'restart failed: session id in use' });
    expect(r.hub.owners.get('tab')).toBe('github:2');
  });

  it('a broker CLOSE failure reports it and CREATEs nothing', async () => {
    const r = rig();
    r.broker.ops.close = async () => ({ ok: false, error: 'nope' });
    await expect(r.hub.restart('tab', ALICE)).rejects.toMatchObject({ code: 'failed', message: 'restart failed: nope' });
    expect(r.broker.created).toEqual([]);
  });

  it('logs the restart with the restarter', async () => {
    const lines: string[] = [];
    const r = rig({ log: createLogger((l) => lines.push(l)) });
    await r.hub.restart('tab', ALICE);
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>)).toContainEqual(
      expect.objectContaining({ level: 'info', msg: 'session restarted', id: 'tab', sessionId: UUID, fresh: false, by: 'alice' })
    );
  });
});
