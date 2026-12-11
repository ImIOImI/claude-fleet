// Attribution for the host's token-spend counters: hosted workspace and session owner.
import type { Attributes } from '@opentelemetry/api';
import { recordTokenUsage, type TokenUsage } from '../main/tokenMetrics.js';
import type { SessionOwner } from '../preload/sessionOwner.js';
import type { Logger } from './log.js';
import type { SessionOwnerStore } from './sessionOwners.js';

export const OWNER_CACHE_MAX = 1_000;

export interface HostTokenSpendOptions {
  workspaceId: string;
  /** Re-read per record: a config reload can rename the workspace. */
  workspaceName: () => string;
  owners: Pick<SessionOwnerStore, 'ownersOf'>;
  log: Logger;
  record?: typeof recordTokenUsage;
}

/** Owner kind and login only: account ids and display names stay out of metric tags. */
export function ownerAttrs(o: SessionOwner | null): Attributes {
  return o ? { owner_kind: o.kind, owner: o.login } : { owner_kind: 'unknown', owner: 'unknown' };
}

export function hostTokenSpend(o: HostTokenSpendOptions): (sessionId: string, usages: readonly TokenUsage[]) => Promise<void> {
  const record = o.record ?? recordTokenUsage;
  // Owner rows are written once at CREATE; a miss is re-queried, a hit never changes.
  const cache = new Map<string, SessionOwner>();
  return async (sessionId, usages) => {
    if (usages.length === 0) return;
    let owner = cache.get(sessionId) ?? null;
    if (!owner) {
      try {
        owner = (await o.owners.ownersOf([sessionId], [o.workspaceId])).get(sessionId) ?? null;
      } catch (err) {
        o.log.log('warn', 'token spend owner lookup failed; recorded without owner', { sessionId, error: (err as Error).message });
      }
      if (owner) {
        if (cache.size >= OWNER_CACHE_MAX) cache.clear();
        cache.set(sessionId, owner);
      }
    }
    record(o.workspaceId, usages, { origin: 'host', workspace_name: o.workspaceName(), ...ownerAttrs(owner) });
  };
}
