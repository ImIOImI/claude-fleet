// fleet-host wiring: config, identity, lease, broker, endpoint, reload, shutdown.
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { hostname } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { AttachHub } from './attachHub.js';
import { automationRpcChannels, runtimeOf } from './automationRpc.js';
import { buildAuthContext, githubProviderFactory, type AuthContext, type ProviderFactory } from './auth.js';
import { brokerOps as realBrokerOps, type BrokerOps } from './brokerOps.js';
import { HostConfigError, loadHostConfig, readHostEnv, type HostConfig } from './config.js';
import { createReloader, watchConfigDir } from './configReload.js';
import { startDrainGate } from './drainGate.js';
import { drainRpcChannels } from './drainRpc.js';
import type { ListenTarget } from './endpoint.js';
import { startCredHelper, type CredServer } from './credServer.js';
import { brokerWatch, EventHub, pruneDeadOwners } from './events.js';
import type { PgTrack } from '../main/store/pgMigrate.js';
import { pgPoolConfig, storeSecretEnvNames } from '../main/store/storeConfig.js';
import { openHostDbRetrying, startDbHealth, type DbHealth, type HostDbHandle } from './hostDb.js';
import { resolveHostWorkspaceId, resolveWorkspaceId } from './hostState.js';
import { startHolder, type Holder } from './holder.js';
import { startHostMetrics } from './otel.js';
import { loadoutScriptSettings, loadoutScriptToken, loadoutScripts } from './loadoutScript.js';
import { historyRpcChannels } from './historyRpc.js';
import { hostMcpArgs } from './hostMcp.js';
import { LEASE_RENEW_MS, LEASE_TTL_MS, LeaseManager, memoryLeaseStore, type LeaseStore, type LostReason } from './lease.js';
import { postgresLeaseStore } from './pgLease.js';
import { createLogger, type Logger, type LogSink } from './log.js';
import type pg from 'pg';
import { brokerRpcChannels } from './rpc.js';
import { restartRpcChannels } from './restartRpc.js';
import { MESH_WAIT_MS, waitForMesh, type MeshState } from './mesh.js';
import { createPublishRoute, hostSecretValues } from './publishRoute.js';
import { createHostServer, installCrashGuards, type HostServer } from './server.js';
import type { OwnerClaim } from './sessionOwners.js';

export const BROKER_POLL_MS = 2_000;
export const OWNER_PRUNE_MS = 60_000;
/** Bound on releasing the lease after a crash; the process then exits regardless. */
export const FATAL_STOP_MS = 2_000;
/** Bound on each of closing the holder's stores and the host pool on shutdown, inside the 30 s grace period. */
export const STORE_CLOSE_MS = 5_000;
/** EX_TEMPFAIL: the host DB is unreachable. fleet-host-entry restarts it without counting toward its crash-loop give-up. */
export const EXIT_DB_UNAVAILABLE = 75;
/** The whole SIGTERM path, inside the host pod's 45 s grace after its 5 s preStop (D154). */
export const SHUTDOWN_DEADLINE_MS = 20_000;

const PG_CONN_ERRNO = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE']);
const NO_MESH = 'no Istio sidecar: credential and MCP ports stay closed; broker connections are plaintext and a STRICT peer will refuse them';

/** Connection-level failures (network, server shutdown, pool connect timeout), not SQL or code errors. */
/** Logs each time the event loop was blocked past `thresholdMs`, when it happened. */
export function watchEventLoop(log: Logger, o: { tickMs?: number; thresholdMs?: number; now?: () => number } = {}): { stop(): void } {
  const tickMs = o.tickMs ?? EVENT_LOOP_TICK_MS;
  const now = o.now ?? (() => performance.now());
  let last = now();
  const t = setInterval(() => {
    const at = now();
    const blockedMs = Math.round(at - last - tickMs);
    last = at;
    if (blockedMs >= (o.thresholdMs ?? EVENT_LOOP_BLOCKED_MS)) log.log('warn', 'event loop blocked', { ms: blockedMs });
  }, tickMs);
  t.unref();
  return { stop: () => clearInterval(t) };
}

export const EVENT_LOOP_TICK_MS = 500;
export const EVENT_LOOP_BLOCKED_MS = 2_000;

const poolStats = (p: pg.Pool | null | undefined) => (p ? { total: p.totalCount, idle: p.idleCount, waiting: p.waitingCount } : null);

export function isDbUnavailable(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && (PG_CONN_ERRNO.has(code) || /^(08|57P0)/.test(code))) return true;
  return /Connection terminated|timeout exceeded when trying to connect|encountered a connection error and is not queryable/i.test((err as Error | null)?.message ?? '');
}

export interface RunHostOptions {
  env?: NodeJS.ProcessEnv;
  /** Defaults to the host DB's lease, or memoryLeaseStore() (single replica only) without db. */
  leaseStore?: LeaseStore;
  leaseRenewMs?: number;
  leaseTtlMs?: number;
  exit?: (code: number) => void;
  /** Signal and crash-event source. */
  proc?: NodeJS.EventEmitter;
  logSink?: LogSink;
  authFactory?: ProviderFactory;
  brokerOps?: BrokerOps;
  ownerPruneMs?: number;
  brokerPollMs?: number;
  fatalStopMs?: number;
  storeCloseMs?: number;
  /** Tests: more store migrations on the holder, run like the real ones. */
  extraStoreTracks?: readonly PgTrack[];
  /** GitHub API base for the App credential helper (tests). */
  githubApiBase?: string;
  /** First retry delay after a failed MCP socket start (tests). */
  mcpRetryMs?: number;
  /** Tests: a stand-in fleet-embedder. */
  embedder?: { launch?: { bin: string; args: string[] }; env?: NodeJS.ProcessEnv };
  /** Tests: how long to wait for the sidecar. */
  meshWaitMs?: number;
  shutdownDeadlineMs?: number;
}

export interface RunningHost {
  server: Server;
  shutdown(code: number): Promise<void>;
}

export async function runHost(opts: RunHostOptions = {}): Promise<RunningHost> {
  const log = createLogger(opts.logSink);
  const proc = opts.proc ?? process;
  const exitRaw = opts.exit ?? ((code: number) => process.exit(code));
  let exited = false;
  const exit = (code: number): void => {
    if (exited) return;
    exited = true;
    exitRaw(code);
  };
  // Node's default SIGHUP action exits; the handler stays for the life of the process.
  let onHup = (): void => undefined;
  proc.on('SIGHUP', () => onHup());
  let lease: LeaseManager | undefined;
  let fatal = false;
  const uninstallGuards = installCrashGuards(
    log,
    () => {
      fatal = true;
      host?.halt(1011, 'host failed');
      const stopped = lease ? lease.stop() : Promise.resolve();
      const bound = new Promise<void>((resolve) => setTimeout(resolve, opts.fatalStopMs ?? FATAL_STOP_MS).unref());
      void Promise.race([stopped, bound]).finally(() => exit(1));
    },
    proc
  );

  const env = readHostEnv(opts.env ?? process.env);
  const otel = startHostMetrics(opts.env ?? process.env, log);
  if ((env.mcpPort !== null) !== (env.mcpAddr !== null)) {
    uninstallGuards();
    throw new HostConfigError('FLEET_HOST_MCP_TCP_PORT and FLEET_HOST_MCP_ADDR are set together');
  }
  if (!env.requireMesh && (env.credPort !== null || env.mcpPort !== null)) {
    uninstallGuards();
    throw new HostConfigError('FLEET_HOST_CRED_TCP_PORT and FLEET_HOST_MCP_TCP_PORT need FLEET_HOST_REQUIRE_MESH=1');
  }
  const factory = opts.authFactory ?? githubProviderFactory;
  let config!: HostConfig;
  let auth!: AuthContext;
  let host: HostServer | undefined;
  let holderP: Promise<Holder | null> | null = null;
  let holderNow: Holder | null = null;
  /** A CREATE that lands while the holder is still starting waits for it rather than run unowned. */
  async function readyHolder(): Promise<Holder> {
    const h = holderNow ?? (holderP ? await holderP : null);
    if (!h || startAbort.signal.aborted) throw new Error('the host store is not open');
    return h;
  }

  const reloader = createReloader({
    path: env.configPath,
    load: loadHostConfig,
    apply: async (next) => {
      config = next;
      auth = buildAuthContext(next, factory);
      if (next.trustedProxyHops > 0) {
        log.log('warn', 'trustedProxyHops > 0: per-address limiting keys on the Twingate connector here; leave 0', {
          trustedProxyHops: next.trustedProxyHops
        });
      }
      await host?.reverifyAll();
      const h = holderP ? await holderP : null;
      await h?.automations.reconcile(next.automations).catch((err: Error) => log.log('error', 'automation reconcile failed', { error: err.message }));
    },
    log
  });
  if (!(await reloader.reload('start'))) {
    uninstallGuards();
    throw new Error(`host config rejected: ${env.configPath}`);
  }
  const procEnv = opts.env ?? process.env;
  try {
    // An invalid db block fails here, before listening; only connecting is retried.
    if (config.db) pgPoolConfig(config.db, procEnv);
    else log.log('warn', 'no db configured: process-local lease and no ingest; run exactly one replica');
  } catch (err) {
    uninstallGuards();
    throw err;
  }
  const startAbort = new AbortController();
  let mesh: MeshState | null = env.requireMesh ? 'checking' : null;
  // Without a sidecar :8081/:8082 would serve tokens and the MCP to the whole cluster in plaintext.
  const meshReady: Promise<boolean> = env.requireMesh
    ? waitForMesh({ url: env.meshReadyUrl, timeoutMs: opts.meshWaitMs ?? MESH_WAIT_MS, signal: startAbort.signal }).then((ok) => {
        mesh = ok ? 'ready' : 'missing';
        if (ok) log.log('info', 'istio sidecar ready');
        else if (!startAbort.signal.aborted) log.log('error', NO_MESH);
        return ok;
      })
    : Promise.resolve(true);
  let cred = null as CredServer | null;
  const scripts = loadoutScripts({ settings: () => loadoutScriptSettings(procEnv), token: loadoutScriptToken(() => cred?.minter ?? null) });
  const credListen: ListenTarget = env.credPort !== null ? { port: env.credPort } : { path: env.credSocket };
  async function startCred(): Promise<void> {
    const app = config.github?.app;
    if (!app) {
      log.log('info', 'github app credential helper off (github.appId unset)');
      return;
    }
    const c = await startCredHelper({ app, listen: credListen, github: () => config.github, log, apiBase: opts.githubApiBase });
    if (startAbort.signal.aborted) await c.close();
    else cred = c;
  }
  if (!env.requireMesh) {
    try {
      await startCred();
    } catch (err) {
      uninstallGuards();
      throw err;
    }
  } else {
    void meshReady
      .then((ok) => (ok && !startAbort.signal.aborted ? startCred() : undefined))
      .catch((err: Error) => {
        log.log('error', 'credential server start failed; exiting', { error: err.message });
        void shutdown(1);
      });
  }

  const ops = opts.brokerOps ?? realBrokerOps(env.brokerAddr ?? env.brokerSocket);
  const mcpListen: ListenTarget = env.mcpPort !== null ? { port: env.mcpPort } : { path: env.mcpSocket };
  const mcpArgs = hostMcpArgs(env.mcpAddr ? { tcp: `${env.mcpAddr.host}:${env.mcpAddr.port}` } : { unix: env.mcpSocket });
  const events = new EventHub();
  const gate = startDrainGate({ ops, log, events });
  const hub = new AttachHub(ops, {
    hostPort: env.port,
    log,
    // Only a known drain refuses; while unknown the broker itself still refuses (D147).
    draining: () => gate.phase() === 'draining',
    createArgs: config.db ? (a) => [...a, ...mcpArgs] : undefined,
    headless: (id) => gate.last()?.sessions.some((s) => s.id === id && s.headless === true) ?? false,
    ...(config.db
      ? {
          recordOwner: async (c: OwnerClaim) => (await readyHolder()).owners.record(c),
          releaseOwner: async (c: OwnerClaim) => (await readyHolder()).owners.release(c.brokerSessionId, c.sessionId),
          pinState: async (sessionId: string) => (await readyHolder()).owners.pinState(sessionId),
          latestSessionOf: async (ids: readonly string[]) => (await readyHolder()).owners.latestSessionOf(ids)
        }
      : {})
  });
  const holderId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  // Set by bringUp(); with db the server listens before they exist.
  let hostDb: HostDbHandle | null = null;
  let dbHealth: DbHealth | null = null;
  let workspaceId: string | null = null;
  let leaseMgr: LeaseManager | null = null;
  let started = false;
  // Reported on lease loss: a blocked event loop misses renewals while the DB looks idle.
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  const loopWatch = watchEventLoop(log);
  let storesPool: pg.Pool | null = null;
  const server = createHostServer({
    workspace: () => ({ ...config.workspace, id: workspaceId as string }),
    auth: () => auth,
    lease: () => leaseMgr?.state ?? 'standby',
    healthy: () => !!leaseMgr?.running && (dbHealth?.ok() ?? true) && (mesh === null || mesh === 'ready'),
    mesh: () => mesh,
    db: () => (!config.db ? 'none' : !dbHealth ? 'connecting' : dbHealth.ok() ? 'ok' : 'down'),
    starting: () => !started,
    draining: () => draining,
    hub,
    events,
    rpc: new Map([
      ...brokerRpcChannels(ops, hub.owners, env.port),
      ...restartRpcChannels(hub),
      ...historyRpcChannels(() => holderNow?.history ?? null, { search: () => config.search.embedder }),
      ...drainRpcChannels(() => holderNow?.drains ?? null, { db: !!config.db }),
      ...automationRpcChannels(() => (holderNow ? runtimeOf(holderNow.automations, () => ({ id: workspaceId as string, name: config.workspace.name })) : null))
    ]),
    // db can't change on reload, so the host's secret values are read once.
    publish: config.db
      ? createPublishRoute({ store: () => holderNow?.publish ?? null, hostSecrets: hostSecretValues(procEnv, storeSecretEnvNames(config.db)), log })
      : undefined,
    log,
    trustedProxyHops: () => config.trustedProxyHops
  });
  host = server;

  const stopWatch = watchConfigDir(
    env.configPath,
    () => void reloader.reload('file change'),
    undefined,
    (err) => log.log('warn', 'config watch failed; SIGHUP still reloads', { error: err.message })
  );
  onHup = () => void reloader.reload('SIGHUP');

  const watch = brokerWatch(ops, events, hub);
  let polling = false;
  const poller = setInterval(() => {
    if (polling || leaseMgr?.state !== 'holder' || events.size === 0) return;
    polling = true;
    watch
      .poll()
      .catch((err: Error) => log.log('warn', 'broker poll failed', { error: err.message }))
      .finally(() => (polling = false));
  }, opts.brokerPollMs ?? BROKER_POLL_MS);
  const pruner = setInterval(() => {
    if (leaseMgr?.state !== 'holder') return;
    pruneDeadOwners(ops, hub).catch((err: Error) => log.log('warn', 'owner prune failed', { error: err.message }));
  }, opts.ownerPruneMs ?? OWNER_PRUNE_MS);

  const storeCloseMs = opts.storeCloseMs ?? STORE_CLOSE_MS;
  async function closeWithin(what: string, close: () => Promise<unknown>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const closed = close().then(
      () => true,
      (err: Error) => {
        log.log('warn', 'store close failed', { what, error: err.message });
        return true;
      }
    );
    const timedOut = new Promise<false>((r) => (timer = setTimeout(() => r(false), storeCloseMs)));
    if (!(await Promise.race([closed, timedOut]))) log.log('warn', 'store close timed out', { what, ms: storeCloseMs });
    clearTimeout(timer);
  }

  let stopping: Promise<void> | null = null;
  let draining = false;
  function shutdown(code: number): Promise<void> {
    stopping ??= (async () => {
      draining = true;
      const deadlineMs = opts.shutdownDeadlineMs ?? SHUTDOWN_DEADLINE_MS;
      const deadline = setTimeout(() => {
        log.log('warn', 'shutdown deadline passed; exiting', { ms: deadlineMs });
        uninstallGuards();
        exit(code);
      }, deadlineMs);
      deadline.unref?.();
      log.log('info', 'shutting down', { code, lease: leaseMgr?.state ?? 'standby' });
      startAbort.abort();
      clearInterval(poller);
      clearInterval(pruner);
      loopDelay.disable();
      loopWatch.stop();
      gate.stop();
      stopWatch();
      onHup = () => undefined;
      proc.off('SIGTERM', onTerm);
      proc.off('SIGINT', onTerm);
      // Frames stop before the lease is released, so no viewer acts during the handover.
      server.halt(1001, 'host shutting down');
      holderNow = null;
      // Holder resources close while the lease still fences their last writes.
      if (holderP) await closeWithin('holder stores', async () => (await holderP)?.stop());
      await leaseMgr?.stop();
      await server.close();
      await cred?.close();
      dbHealth?.stop();
      const pool = hostDb;
      if (pool) await closeWithin('host pool', () => pool.end());
      if (otel) await closeWithin('otlp metrics', () => otel.stop());
      uninstallGuards();
      clearTimeout(deadline);
      if (!fatal) exit(code);
    })();
    return stopping;
  }
  const onTerm = (): void => void shutdown(0);
  proc.once('SIGTERM', onTerm);
  proc.once('SIGINT', onTerm);

  async function bringUp(): Promise<void> {
    let id: string;
    if (config.db) {
      const h = await openHostDbRetrying(config.db, { env: procEnv, log, signal: startAbort.signal });
      hostDb = h;
      dbHealth = startDbHealth(h.ping, { log, context: () => ({ hostPool: poolStats(h.pool), storesPool: poolStats(storesPool) }) });
      id = await resolveHostWorkspaceId(h.k, env.stateDir, config.workspace.id, log);
    } else {
      id = await resolveWorkspaceId(env.stateDir, config.workspace.id);
    }
    if (startAbort.signal.aborted) return;
    const renewMs = opts.leaseRenewMs ?? LEASE_RENEW_MS;
    const ttlMs = opts.leaseTtlMs ?? LEASE_TTL_MS;
    workspaceId = id;
    const pgStore = hostDb ? postgresLeaseStore(hostDb.k, id, { lockTimeoutMs: Math.floor((ttlMs - renewMs) / 2) }) : null;
    // What a missed renewal was waiting on: the store call's phase, pool saturation, or a blocked event loop.
    const leaseDiag = () => ({
      ...m.diagnostics(),
      call: pgStore?.inFlight() ?? null,
      hostPool: poolStats(hostDb?.pool),
      storesPool: poolStats(storesPool),
      loopDelayMaxMs: Math.round(loopDelay.max / 1e6),
      loopDelayP99Ms: Math.round(loopDelay.percentile(99) / 1e6)
    });
    const m: LeaseManager = new LeaseManager({
      holder: holderId,
      store: opts.leaseStore ?? pgStore ?? memoryLeaseStore(),
      renewMs,
      ttlMs,
      onError: (err) => log.log('warn', 'lease store error', { error: err.message, ...leaseDiag() })
    });
    leaseMgr = m;
    lease = m;
    m.on('acquired', (epoch: number) => {
      log.log('info', 'lease acquired', { epoch, workspaceId: id });
      const db = config.db;
      if (!db || startAbort.signal.aborted) return;
      holderP = startHolder({
        db,
        env: procEnv,
        workspaceId: id,
        holder: holderId,
        epoch: () => (m.state === 'holder' ? m.epoch : null),
        onLost: () => m.markLost('superseded'),
        log,
        projectsDir: env.projectsDir,
        rescanMs: env.rescanMs,
        extraTracks: opts.extraStoreTracks,
        ops,
        events,
        workspace: () => ({ id, name: config.workspace.name }),
        automations: () => config.automations,
        mcp: { listen: mcpListen, args: mcpArgs, ready: meshReady },
        mcpRetryMs: opts.mcpRetryMs,
        search: config.search,
        embedDir: env.embedDir,
        embedder: opts.embedder,
        gate,
        scripts,
        onStoresPool: (p) => (storesPool = p)
      })
        .catch((err: Error) => {
          log.log('error', 'holder start failed; giving up the lease', { error: err.message });
          m.markLost(isDbUnavailable(err) ? 'unreachable' : 'superseded');
          return null;
        })
        .then((h) => {
          // A holder that finishes starting after shutdown began is only stopped, never served.
          if (!startAbort.signal.aborted) holderNow = h;
          return h;
        });
    });
    m.on('lost', (reason: LostReason) => {
      log.log('error', 'lease lost; exiting', { reason, ...leaseDiag() });
      void shutdown(reason === 'unreachable' ? EXIT_DB_UNAVAILABLE : 1);
    });
    m.start();
    if (config.db) await m.tick();
    started = true;
  }

  if (!config.db) {
    try {
      await bringUp();
    } catch (err) {
      startAbort.abort();
      gate.stop();
      await cred?.close();
      uninstallGuards();
      throw err;
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.server.once('error', reject);
      server.server.listen(env.port, '0.0.0.0', () => {
        server.server.off('error', reject);
        resolve();
      });
    });
  } catch (err) {
    startAbort.abort();
    gate.stop();
    await cred?.close();
    uninstallGuards();
    throw err;
  }
  log.log('info', 'fleet-host listening', { port: env.port, workspaceId, workspace: config.workspace.name });
  if (config.db) {
    void bringUp().then(
      () => started && log.log('info', 'fleet-host ready', { workspaceId, lease: leaseMgr?.state }),
      (err: Error) => {
        if (startAbort.signal.aborted) return;
        log.log('error', 'host start failed; exiting', { error: err.message });
        void shutdown(isDbUnavailable(err) ? EXIT_DB_UNAVAILABLE : 1);
      }
    );
  }
  return { server: server.server, shutdown };
}
