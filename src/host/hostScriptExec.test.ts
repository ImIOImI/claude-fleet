import { describe, expect, it } from 'vitest';
import { HOST_RESTART_ERROR, StepError } from '../main/automations/runner.js';
import { hostScriptExec, NO_SCRIPT_BROKER, SCRIPT_BACKSTOP_MS, scriptBrokerEnv, type HostScriptExecOptions } from './hostScriptExec.js';
import { fakeBroker } from './testFakes.js';

const RUN = '01JC0000000000000000000001';
const SID = `auto-${RUN}-sync`;
const opts = (def: Record<string, unknown>, timeoutMs = 60_000, env: Record<string, string> = { FLEET_RUN_ID: RUN }) => ({ automationId: 'A1', runId: RUN, stepId: 'sync', def, script: '', env, timeoutMs });
const target = { kind: 'container' as const, workspaceId: 'W' };
const tick = () => new Promise((x) => setImmediate(x));

function rig(over: Partial<HostScriptExecOptions> = {}) {
  const b = fakeBroker();
  let t = 0;
  const log: string[] = [];
  const states: Array<'alive' | 'ended' | 'missing' | 'interrupted'> = [];
  const o: HostScriptExecOptions = {
    ops: b.ops, scripts: { get: async (r) => ({ commit: 'c'.repeat(40), text: '#!/bin/bash\necho hi\n', label: `${r.loadout} cccccccccccc ${r.file}` }) },
    waitServing: async () => true, features: () => ['script'], fence: async () => { log.push('fence'); },
    onDraining: async (id) => { log.push(`retry ${id}`); }, created: (id) => log.push(`created ${id}`), finished: (id) => log.push(`finished ${id}`),
    state: async (id) => states.shift() ?? (b.scripts.get(id)?.result ? 'ended' : 'alive'), now: () => t,
    // Yields a macrotask so the test can finish the fake script between polls.
    sleep: async (ms) => { t += ms; await tick(); }, ...over
  };
  return { b, o, log, states, now: () => t, exec: hostScriptExec(o) };
}

describe('hostScriptExec (D180–D182)', () => {
  it('runs an image path as exec, a loadout file as run text, and returns the released result', async () => {
    const r = rig();
    const p = r.exec(target, opts({ path: '/opt/fleet-agent/bin/s.sh' }));
    await tick();
    r.b.finishScript(SID, { exitCode: 10, stdout: '{"todo":{"title":"t"}}\n', stderr: 'w\n' });
    expect(await p).toEqual({ exitCode: 10, stdout: '{"todo":{"title":"t"}}\n', stderr: 'w\n', timedOut: false, via: 'workspace', source: '/opt/fleet-agent/bin/s.sh' });
    expect(r.b.created[0]).toEqual({ id: SID, args: [], headless: true, script: { exec: '/opt/fleet-agent/bin/s.sh', env: { FLEET_RUN_ID: RUN }, dir: '/workspace/automations/A1', timeoutMs: 60_000 } });
    expect(r.b.scripts.get(SID)!.released).toBe(true);
    expect(r.log).toEqual(['fence', `created ${SID}`, `finished ${SID}`]);

    const l = rig();
    const q = l.exec(target, opts({ loadout: 'git-sync@1.0.0', file: 'a.sh' }));
    await tick();
    l.b.finishScript(SID, { exitCode: 0 });
    expect((await q).source).toBe('git-sync@1.0.0 cccccccccccc a.sh');
    expect(l.b.created[0].script).toMatchObject({ run: '#!/bin/bash\necho hi\n' });
    expect(l.b.created[0].script!.exec).toBeUndefined();
  });
  it('passes a truncated stdout through', async () => {
    const r = rig();
    const p = r.exec(target, opts({ path: '/opt/x' }));
    await tick();
    r.b.finishScript(SID, { exitCode: 0, stdout: 'abc', stdoutTruncated: true });
    expect(await p).toMatchObject({ stdout: 'abc', stdoutTruncated: true });
  });
  it('sends only the allowlisted env keys', async () => {
    expect(scriptBrokerEnv({ FLEET_RUN_ID: 'r', FLEET_AUTOMATION: 'a', FLEET_ARGS: '{}', FLEET_STATE: '{}', FLEET_TRIGGER: '{}', ARG_SINCE: '2h', TOKEN: 'x', FLEET_HOST_CRED_ADDR: 'y', FLEET_SCRATCH: 'z', arg_x: 'w' }))
      .toEqual({ FLEET_RUN_ID: 'r', FLEET_AUTOMATION: 'a', FLEET_ARGS: '{}', FLEET_STATE: '{}', FLEET_TRIGGER: '{}', ARG_SINCE: '2h' });
    const r = rig();
    const p = r.exec(target, opts({ path: '/opt/x' }, 60_000, { FLEET_RUN_ID: RUN, SECRET: 's' }));
    await tick();
    r.b.finishScript(SID, {});
    await p;
    expect(r.b.created[0].script!.env).toEqual({ FLEET_RUN_ID: RUN });
  });
  it('never sends a script CREATE to a broker without the script feature', async () => {
    const stale = rig({ features: () => [] });
    stale.b.ops.status = async () => ({ instance: 'i', phase: 'serving', features: ['script'], sessions: [] });
    await expect(stale.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow(NO_SCRIPT_BROKER);
    expect(stale.b.created).toEqual([]);
    const s = rig({ features: () => null });
    s.b.ops.status = async () => ({ instance: 'i', phase: 'serving', sessions: [] });
    await expect(s.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow(NO_SCRIPT_BROKER);
    expect(s.b.created).toEqual([]);
    const noStatus = rig({ features: () => null });
    delete noStatus.b.ops.status;
    await expect(noStatus.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow(NO_SCRIPT_BROKER);
    const silent = rig({ features: () => null });
    silent.b.ops.status = async () => { throw new Error('broker: STATE timed out'); };
    await expect(silent.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow(NO_SCRIPT_BROKER);
    const nullStatus = rig({ features: () => null });
    await expect(nullStatus.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow(NO_SCRIPT_BROKER);
    const noResult = rig();
    delete noResult.b.ops.result;
    await expect(noResult.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow(NO_SCRIPT_BROKER);
    for (const x of [silent, nullStatus, noResult, noStatus]) expect(x.b.created).toEqual([]);
  });
  it('asks STATUS when there is no STATE, and runs when it lists script', async () => {
    const r = rig({ features: () => null });
    r.b.ops.status = async () => ({ instance: 'i', phase: 'serving', features: ['script'], sessions: [] });
    const p = r.exec(target, opts({ path: '/opt/x' }));
    await tick();
    r.b.finishScript(SID, {});
    expect(await p).toMatchObject({ exitCode: 0 });
  });
  it('turns a draining refusal and a drain-cut session into interrupted', async () => {
    const d = rig();
    d.b.ops.create = async () => ({ ok: false, error: 'draining: the workspace is restarting' });
    const e = await d.exec(target, opts({ path: '/opt/x' })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StepError);
    expect(e).toMatchObject({ message: HOST_RESTART_ERROR, status: 'interrupted' });
    expect(d.log).toContain(`retry ${SID}`);
    const i = rig();
    i.states.push('interrupted');
    await expect(i.exec(target, opts({ path: '/opt/x' }))).rejects.toMatchObject({ message: HOST_RESTART_ERROR, status: 'interrupted' });
    expect(i.b.scripts.get(SID)!.released).toBe(false);
    expect(i.log).toContain(`finished ${SID}`);
  });
  it('fails another CREATE refusal plainly', async () => {
    const d = rig();
    d.b.ops.create = async () => ({ ok: false, error: 'script: env key "X" is reserved' });
    await expect(d.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow('could not start the script: script: env key "X" is reserved');
    expect(d.log).not.toContain(`retry ${SID}`);
  });
  it('fails a missing session, a gate that never serves, and times out at the backstop', async () => {
    const m = rig();
    m.states.push('missing');
    await expect(m.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow('the script session disappeared');
    const g = rig({ waitServing: async () => false });
    await expect(g.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow('the workspace is still restarting');
    expect(g.b.created).toEqual([]);
    const t = rig();
    const r = await t.exec(target, opts({ path: '/opt/x' }, 5_000));
    expect(r).toMatchObject({ timedOut: true, exitCode: 137 });
    expect(t.b.scripts.get(SID)!.released).toBe(true);
    expect(t.now()).toBeGreaterThanOrEqual(5_000 + SCRIPT_BACKSTOP_MS);
    expect(t.now()).toBeLessThan(5_000 + SCRIPT_BACKSTOP_MS + 2_001);
    expect(SCRIPT_BACKSTOP_MS).toBe(30_000);
  });
  it('releases the session when the step fails after CREATE, except when interrupted', async () => {
    const e = rig({ state: async () => { throw new Error('broker unreachable'); } });
    await expect(e.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow('broker unreachable');
    expect(e.b.scripts.get(SID)!.released).toBe(true);
    const bad = rig();
    bad.states.push('ended');
    const asked: boolean[] = [];
    bad.b.ops.result = async (_id, release) => {
      asked.push(release);
      return { ok: false, error: 'boom', alive: false, exitCode: -1, timedOut: false, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false };
    };
    await expect(bad.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow("could not read the script's result: boom");
    expect(asked).toEqual([true, true]);
    const gone = rig();
    gone.b.ops.result = async () => { throw new Error('closed'); };
    gone.states.push('missing');
    await expect(gone.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow('the script session disappeared');
  });
  it('refuses a step budget under the broker\'s 5 s minimum as timed out, before touching the broker', async () => {
    const r = rig();
    const e = await r.exec(target, opts({ path: '/opt/x' }, 4_999)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StepError);
    expect(e).toMatchObject({ message: 'the run passed its timeout', status: 'timed-out' });
    expect(r.b.created).toEqual([]);
    expect(r.log).toEqual([]);
  });
  it('fails a loadout step when the host has no resolver, and an inline step, without touching the broker', async () => {
    const n = rig({ scripts: null });
    await expect(n.exec(target, opts({ loadout: 'git-sync@1.0.0', file: 'a.sh' }))).rejects.toThrow('git-sync@1.0.0: loadout scripts are not available on this host');
    const i = rig();
    await expect(i.exec(target, opts({ run: 'echo hi' }))).rejects.toThrow('inline scripts are not available on a remote host');
    for (const x of [n, i]) { expect(x.b.created).toEqual([]); expect(x.log).toEqual([]); }
  });
  it('matches the real broker when a live script is released', async () => {
    const b = fakeBroker();
    await b.ops.create(SID, 0, 0, [], { headless: true, script: { run: 'x', env: {}, dir: '/workspace/a', timeoutMs: 5000 } });
    expect(await b.ops.list()).toEqual([{ id: SID, alive: true }]);
    expect(await b.ops.result!(SID, true)).toMatchObject({ ok: true, alive: false, exitCode: 137, ended: 'released' });
    expect(await b.ops.result!(SID, false)).toMatchObject({ ok: false, error: 'session: not found' });
    await b.ops.create('s2', 0, 0, [], { headless: true, script: { run: 'x', env: {}, dir: '/workspace/a', timeoutMs: 5000 } });
    b.finishScript('s2', { ended: 'drain-interrupted' });
    expect(await b.ops.list()).toEqual([{ id: 's2', alive: false, ended: 'drain-interrupted' }]);
  });
});
