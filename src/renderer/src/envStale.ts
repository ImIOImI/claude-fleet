// Recreate prompts for a workspace whose vault env changed after its
// container was created / its local sessions spawned (`envStale`), or whose
// container predates AWS_CONFIG_FILE while it has AWS roles (`awsEnvMissing`).

type Kind = 'container' | 'local' | 'remote';
type State = 'running' | 'paused' | 'stopped' | 'deleted' | 'unreachable';

type StaleFlags = { envStale?: boolean; awsEnvMissing?: boolean };

export function startAction(w: { kind: Kind; state: State } & StaleFlags): 'start' | 'prompt' {
  return w.kind === 'container' && w.state === 'stopped' && (w.envStale === true || w.awsEnvMissing === true) ? 'prompt' : 'start';
}

/** Why a stopped container's start asks first; the vault reason wins. */
export function startPromptReason(w: StaleFlags): 'env' | 'aws' {
  return w.envStale ? 'env' : 'aws';
}

export type RecreateBanner = 'edit' | 'env-container' | 'env-local' | 'aws-container';

export function recreateBanner(
  w: { id: string; kind: Kind; state: State } & StaleFlags,
  editPending: ReadonlySet<string>,
  envDismissed: ReadonlySet<string>
): RecreateBanner | null {
  if (editPending.has(w.id)) return 'edit';
  if (envDismissed.has(w.id)) return null;
  const liveContainer = w.kind === 'container' && (w.state === 'running' || w.state === 'paused');
  if (liveContainer && !w.envStale && w.awsEnvMissing) return 'aws-container';
  if (!w.envStale) return null;
  if (liveContainer) return 'env-container';
  if (w.kind === 'local' && w.state === 'running') return 'env-local';
  return null;
}

export function dismissEnv(prev: Set<string>, id: string): Set<string> {
  if (prev.has(id)) return prev;
  return new Set(prev).add(id);
}

export function clearOnVaultChange(prev: Set<string>): Set<string> {
  return prev.size === 0 ? prev : new Set();
}

let restartSeq = 0;

/** Per-workspace restart-sessions tokens; a TerminalPane consumes its own. */
export function requestRestart(prev: Record<string, number>, id: string): Record<string, number> {
  return { ...prev, [id]: ++restartSeq };
}

export function consumeRestart(prev: Record<string, number>, id: string): Record<string, number> {
  if (!(id in prev)) return prev;
  const next = { ...prev };
  delete next[id];
  return next;
}
