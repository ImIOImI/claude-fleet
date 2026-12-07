import { lookupResumableBrokerSession } from './db.js';
import { logError } from './errorLog.js';

/**
 * Which claude session (if any) an attach should `--resume`.
 * - An explicit target (Sessions-pane resume, tab Refresh) always wins.
 * - A tab with a live pty re-attaches; resume args would be ignored anyway.
 * - Otherwise the tab's process is gone (app restart for local, container
 *   restart for docker). Resume the tab's verified broker→claude mapping so
 *   restored tabs pick their conversations back up instead of spawning fresh.
 * - A rejecting lookup (dormant DB in mock mode) degrades to a fresh spawn.
 */
export async function effectiveResumeOf(
  explicit: string | undefined,
  hasLivePty: boolean,
  lookupResumable: () => Promise<string | null>
): Promise<string | undefined> {
  if (explicit) return explicit;
  if (hasLivePty) return undefined;
  try {
    return (await lookupResumable()) ?? undefined;
  } catch {
    return undefined;
  }
}

let resumeLookupTimeoutMs = 3000;
let resumeTimeoutLogged = false;

/** Test-only. */
export function _setResumeLookupTimeoutForTest(ms: number): void {
  resumeLookupTimeoutMs = ms;
}

/** Resolves null (and calls onTimeout) if `p` hasn't settled within `ms`. */
function withTimeout<T>(p: Promise<T | null>, ms: number, onTimeout: () => void): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      resolve(null);
    }, ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/** effectiveResumeOf against the state DB, bounded so a slow DB falls back to
 *  a fresh spawn instead of stalling the attach. */
export function autoResumeOf(
  workspaceId: string,
  brokerSessionId: string,
  explicit: string | undefined,
  hasLivePty: boolean
): Promise<string | undefined> {
  return effectiveResumeOf(explicit, hasLivePty, () =>
    withTimeout(lookupResumableBrokerSession(workspaceId, brokerSessionId), resumeLookupTimeoutMs, () => {
      if (resumeTimeoutLogged) return;
      resumeTimeoutLogged = true;
      logError({
        source: 'main',
        type: 'resume-lookup-timeout',
        level: 'warn',
        message: `resume lookup exceeded ${resumeLookupTimeoutMs} ms; spawning without --resume`,
        workspaceId,
        extra: { brokerSessionId }
      });
    })
  );
}
