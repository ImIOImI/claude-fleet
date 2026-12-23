// Recreate prompts for a workspace whose vault env changed after its
// container was created / its local sessions spawned (`envStale`), or whose
// container predates the env its AWS roles (`awsEnvMissing`) or GitHub access
// (`githubEnvMissing`) need. One recreate fixes both.

type Kind = 'container' | 'local' | 'remote';
type State = 'running' | 'paused' | 'stopped' | 'deleted' | 'unreachable';

type StaleFlags = { envStale?: boolean; awsEnvMissing?: boolean; githubEnvMissing?: boolean };

function credsMissing(w: StaleFlags): boolean {
  return w.awsEnvMissing === true || w.githubEnvMissing === true;
}

export function startAction(w: { kind: Kind; state: State } & StaleFlags): 'start' | 'prompt' {
  return w.kind === 'container' && w.state === 'stopped' && (w.envStale === true || credsMissing(w)) ? 'prompt' : 'start';
}

/** Why a stopped container's start asks first; the vault reason wins. */
export function startPromptReason(w: StaleFlags): 'env' | 'creds' {
  return w.envStale ? 'env' : 'creds';
}

/** What a `creds` recreate turns on, e.g. "AWS roles and GitHub access". */
export function missingCredsLabel(w: StaleFlags): string {
  if (w.awsEnvMissing && w.githubEnvMissing) return 'AWS roles and GitHub access';
  return w.githubEnvMissing ? 'GitHub access' : 'AWS roles';
}

/** The start dialog's reason line. */
export function startPromptNote(w: StaleFlags): string {
  if (startPromptReason(w) === 'env') return 'Env changed since this container was created.';
  const label = missingCredsLabel(w);
  return `This container was created before ${label}. ${label === 'GitHub access' ? 'It works' : 'They work'} after a recreate.`;
}

export type RecreateBanner = 'edit' | 'env-container' | 'env-local' | 'creds-container';

export function recreateBanner(
  w: { id: string; kind: Kind; state: State } & StaleFlags,
  editPending: ReadonlySet<string>,
  envDismissed: ReadonlySet<string>
): RecreateBanner | null {
  if (editPending.has(w.id)) return 'edit';
  if (envDismissed.has(w.id)) return null;
  const liveContainer = w.kind === 'container' && (w.state === 'running' || w.state === 'paused');
  if (liveContainer && !w.envStale && credsMissing(w)) return 'creds-container';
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
