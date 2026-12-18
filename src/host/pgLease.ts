// host_lease on the host DB, and the fence every store write passes through.
// Expiry is judged on the DB's clock_timestamp(), never the pod's clock.
import { sql, type Kysely, type Transaction } from 'kysely';
import type { WriteHook } from '../main/store/postgres.js';
import type { HostDb } from './hostSchema.js';
import type { LeaseStore } from './lease.js';

const ms = (n: number) => sql`${n} * interval '1 millisecond'`;

/**
 * `k` must be unfenced. clock_timestamp(), not now(): a statement that waited on the row lock judges expiry at grant time.
 * `lockTimeoutMs` must be under the LeaseManager's store-call timeouts, so a held row lock fails the call instead of hanging it.
 */
/** Where the in-flight store call is: `connect` covers pool wait, connect and BEGIN. */
export type LeaseCallPhase = 'connect' | 'statement' | 'commit';
export interface LeaseCallState { op: 'acquire' | 'renew' | 'release'; phase: LeaseCallPhase; ms: number; phaseMs: number }

export type PgLeaseStore = LeaseStore & {
  /** The call in flight, for diagnosing a renewal that missed its deadline. */
  inFlight(): LeaseCallState | null;
};

export function postgresLeaseStore(k: Kysely<HostDb>, workspaceId: string, o: { lockTimeoutMs?: number; now?: () => number } = {}): PgLeaseStore {
  const lockMs = String(o.lockTimeoutMs ?? 10_000);
  const clock = o.now ?? (() => performance.now());
  let cur: { op: LeaseCallState['op']; phase: LeaseCallPhase; at: number; phaseAt: number } | null = null;
  const enter = (phase: LeaseCallPhase): void => {
    if (cur) cur = { ...cur, phase, phaseAt: clock() };
  };
  const inTx = <R>(op: LeaseCallState['op'], f: (trx: Transaction<HostDb>) => Promise<R>): Promise<R> => {
    const at = clock();
    const mine = { op, phase: 'connect' as LeaseCallPhase, at, phaseAt: at };
    cur = mine;
    return k.transaction().execute(async (trx) => {
      enter('statement');
      await sql`SELECT set_config('lock_timeout', ${lockMs}, true)`.execute(trx);
      const r = await f(trx);
      enter('commit');
      return r;
    }).finally(() => {
      if (cur?.at === mine.at && cur.op === op) cur = null;
    });
  };
  // FOR UPDATE conflicts with the fence's FOR KEY SHARE: a takeover or release waits for in-flight fenced writes.
  // renew is a non-key UPDATE, which doesn't, so fenced writes can't starve it.
  const exclusive = (trx: Transaction<HostDb>) => sql`SELECT 1 FROM host_lease WHERE workspace_id = ${workspaceId} FOR UPDATE`.execute(trx);
  return {
    tryAcquire: (holder, _now, ttlMs) => inTx('acquire', async (trx) => {
      await exclusive(trx);
      const r = await sql<{ epoch: number }>`
        INSERT INTO host_lease AS l (workspace_id, holder, epoch, expires_at)
          VALUES (${workspaceId}, ${holder}, 1, clock_timestamp() + ${ms(ttlMs)})
        ON CONFLICT (workspace_id) DO UPDATE
          SET holder = EXCLUDED.holder, epoch = l.epoch + 1, expires_at = clock_timestamp() + ${ms(ttlMs)}
          WHERE l.holder IS NULL OR l.holder = EXCLUDED.holder OR l.expires_at <= clock_timestamp()
        RETURNING epoch`.execute(trx);
      return r.rows[0]?.epoch ?? null;
    }),
    renew: (holder, epoch, _now, ttlMs) => inTx('renew', async (trx) => {
      const r = await sql`
        UPDATE host_lease SET expires_at = clock_timestamp() + ${ms(ttlMs)}
         WHERE workspace_id = ${workspaceId} AND holder = ${holder} AND epoch = ${epoch}`.execute(trx);
      return r.numAffectedRows === 1n;
    }),
    release: (holder, epoch) => inTx('release', async (trx) => {
      await exclusive(trx);
      await sql`
        UPDATE host_lease SET holder = NULL, expires_at = clock_timestamp()
         WHERE workspace_id = ${workspaceId} AND holder = ${holder} AND epoch = ${epoch}`.execute(trx);
    }),
    inFlight() {
      if (!cur) return null;
      const t = clock();
      return { op: cur.op, phase: cur.phase, ms: Math.round(t - cur.at), phaseMs: Math.round(t - cur.phaseAt) };
    }
  };
}

export class LeaseLostError extends Error {
  constructor(detail: string) {
    super(`lease lost: ${detail}`);
    this.name = 'LeaseLostError';
  }
}

export interface FenceTarget {
  workspaceId: string;
  holder: string;
  /** The epoch this process holds, or null when it holds none. */
  epoch(): number | null;
  onLost(err: LeaseLostError): void;
}

/** The store's afterBeginWrite hook. FOR KEY SHARE makes a takeover (FOR UPDATE) wait for in-flight fenced writes, and every write after it see the new epoch. */
export function leaseFence(t: FenceTarget): WriteHook {
  let reported = false;
  // onLost once: later refusals (closeDb's `select 1` on the way out) only throw.
  const lost = (detail: string): never => {
    const err = new LeaseLostError(detail);
    if (!reported) {
      reported = true;
      t.onLost(err);
    }
    throw err;
  };
  return async (exec) => {
    const mine = t.epoch();
    if (mine === null) return lost('not the holder');
    const rows = (await exec(
      'SELECT holder, epoch, expires_at > clock_timestamp() AS live FROM host_lease WHERE workspace_id = $1 FOR KEY SHARE',
      [t.workspaceId]
    )) as { holder: string | null; epoch: number; live: boolean }[];
    const row = rows[0];
    if (!row) return lost('no lease row');
    if (row.holder !== t.holder || Number(row.epoch) !== mine || !row.live) {
      lost(`epoch ${row.epoch}, held by ${row.holder === t.holder ? 'this process' : 'another'}${row.live ? '' : ', expired'}`);
    }
  };
}
