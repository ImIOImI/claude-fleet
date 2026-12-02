// Script steps in the hosted workspace's container, over the broker (SPEC §7 Host automations › Script steps, D180–D182).
import type { ScriptStepDef } from '../preload/inboxTypes.js';
import type { BrokerScriptSpec } from '../main/broker.js';
import { HOST_RESTART_ERROR, StepError, type RunnerDeps } from '../main/automations/runner.js';
import type { BrokerOps } from './brokerOps.js';
import type { LoadoutScripts } from './loadoutScript.js';

export const SCRIPT_FEATURE = 'script';
export const SCRIPT_POLL_MS = 2_000;
/** Past the broker's own deadline: TERM, 5 s grace, then a release that may block up to 5 s more. */
export const SCRIPT_BACKSTOP_MS = 30_000;
export const NO_SCRIPT_BROKER = "the workspace's broker can't run script steps; update the runner image";

/** The only env keys the broker accepts from a request (scriptProtocol's inputs). */
const ENV_KEYS = new Set(['FLEET_RUN_ID', 'FLEET_AUTOMATION', 'FLEET_ARGS', 'FLEET_STATE', 'FLEET_TRIGGER']);
const ARG_KEY = /^ARG_[A-Z0-9_]+$/;

type SessionState = 'alive' | 'ended' | 'missing' | 'interrupted';

export interface HostScriptExecOptions {
  ops: Pick<BrokerOps, 'create' | 'result' | 'status'>;
  scripts: LoadoutScripts | null;
  waitServing(): Promise<boolean>;
  /** The last STATE's features; null when there is no STATE (no drain gate). */
  features(): readonly string[] | null;
  /** The lease fence (an empty write transaction). */
  fence(): Promise<void>;
  /** The broker refused CREATE as draining: queue the run's one re-run. */
  onDraining(sessionId: string): Promise<void>;
  created(sessionId: string): void;
  state(sessionId: string): Promise<SessionState>;
  finished(sessionId: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export function scriptBrokerEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => ENV_KEYS.has(k) || ARG_KEY.test(k)));
}

async function source(scripts: LoadoutScripts | null, def: ScriptStepDef['script']): Promise<{ spec: Pick<BrokerScriptSpec, 'run' | 'exec'>; label: string }> {
  if (def.path) return { spec: { exec: def.path }, label: def.path };
  if (def.loadout && def.file) {
    if (!scripts) throw new Error(`${def.loadout}: loadout scripts are not available on this host`);
    const s = await scripts.get({ loadout: def.loadout, file: def.file });
    return { spec: { run: s.text }, label: s.label };
  }
  throw new Error('inline scripts are not available on a remote host');
}

/** An old broker ignores CREATE.script and would start a bare claude: never send one unless it advertises the feature. */
async function canRunScripts(o: HostScriptExecOptions): Promise<boolean> {
  if (!o.ops.result) return false;
  const features = o.features() ?? (await o.ops.status?.().catch(() => null))?.features ?? [];
  return features.includes(SCRIPT_FEATURE);
}

export function hostScriptExec(o: HostScriptExecOptions): NonNullable<RunnerDeps['execScript']> {
  return async (_target, opts) => {
    const sessionId = `auto-${opts.runId}-${opts.stepId}`;
    // The broker refuses timeoutMs under 5 s; a late step has only the run's remainder.
    if (opts.timeoutMs < 5_000) throw new StepError('the run passed its timeout', 'timed-out');
    if (!(await o.waitServing())) throw new Error('the workspace is still restarting');
    if (!(await canRunScripts(o))) throw new Error(NO_SCRIPT_BROKER);
    const result = o.ops.result!;
    const { spec, label } = await source(o.scripts, opts.def);
    await o.fence();
    const r = await o.ops.create(sessionId, 0, 0, [], {
      headless: true,
      script: { ...spec, env: scriptBrokerEnv(opts.env), dir: `/workspace/automations/${opts.automationId}`, timeoutMs: opts.timeoutMs }
    });
    if (!r.ok) {
      if (r.error?.startsWith('draining')) {
        await o.onDraining(sessionId);
        throw new StepError(HOST_RESTART_ERROR, 'interrupted');
      }
      throw new Error(`could not start the script: ${r.error ?? 'unknown broker error'}`);
    }
    o.created(sessionId);
    try {
      const backstop = o.now() + opts.timeoutMs + SCRIPT_BACKSTOP_MS;
      for (;;) {
        await o.sleep(SCRIPT_POLL_MS);
        const st = await o.state(sessionId);
        // Left in the broker: hostDrain reads its drain end reason, and retention drops it.
        if (st === 'interrupted') throw new StepError(HOST_RESTART_ERROR, 'interrupted');
        if (st === 'missing') throw new Error('the script session disappeared');
        if (st === 'ended' || o.now() >= backstop) {
          const res = await result(sessionId, true);
          if (!res.ok) throw new Error(`could not read the script's result: ${res.error ?? 'unknown broker error'}`);
          return {
            exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, timedOut: st !== 'ended' || res.timedOut,
            ...(res.stdoutTruncated ? { stdoutTruncated: true } : {}), via: 'workspace', source: label
          };
        }
      }
    } catch (e) {
      // An interrupted session stays for hostDrain; any other failure must not leave it running past concurrency: skip.
      if (!(e instanceof StepError && e.status === 'interrupted')) await result(sessionId, true).catch(() => undefined);
      throw e;
    } finally {
      o.finished(sessionId);
    }
  };
}
