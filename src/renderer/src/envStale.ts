// Recreate prompts for a workspace whose vault env changed after its
// container was created / its local sessions spawned (`envStale`), or whose
// container predates the env its AWS roles (`awsEnvMissing`) or GitHub access
// (`githubEnvMissing`) need, or that still sits on Docker's default bridge
// (`sharedNetwork`), whose TCP broker has no token (`brokerTokenMissing`),
// or that isn't behind the network gateway yet (`gatewayMissing`), or not
// on its encrypted link to the gateway (`linkMissing`). One recreate fixes all of them.

type Kind = 'container' | 'local' | 'remote';
type State = 'running' | 'paused' | 'stopped' | 'deleted' | 'unreachable';

type StaleFlags = {
  envStale?: boolean;
  awsEnvMissing?: boolean;
  githubEnvMissing?: boolean;
  sharedNetwork?: boolean;
  brokerTokenMissing?: boolean;
  gatewayMissing?: boolean;
  linkMissing?: boolean;
};

function credsMissing(w: StaleFlags): boolean {
  return w.awsEnvMissing === true || w.githubEnvMissing === true || w.sharedNetwork === true || w.brokerTokenMissing === true || w.gatewayMissing === true || w.linkMissing === true;
}

const GATEWAY_TITLE = 'Recreate to move behind the network gateway';
const GATEWAY_NOTE = 'Recreate to move this workspace behind the network gateway. Until then it can reach your computer and local network.';

const LINK_TITLE = 'Recreate to encrypt the link to the gateway';
const LINK_NOTE = 'Recreate to move this workspace onto an encrypted link to the gateway.';

const BROKER_TOKEN_TITLE = 'Recreate to secure the terminal connection';
const BROKER_TOKEN_NOTE = "This workspace's terminal connection has no password. Other containers on its network could control its sessions.";
const BROKER_TOKEN_START = `${BROKER_TOKEN_NOTE} Recreate to secure it.`;

const SHARED_NETWORK_NOTE = "This container is on Docker's shared network, where other workspaces can reach its ports.";
const SHARED_NETWORK_ALSO = "It also moves the container off Docker's shared network.";

export function startAction(w: { kind: Kind; state: State } & StaleFlags): 'start' | 'prompt' {
  return w.kind === 'container' && w.state === 'stopped' && (w.envStale === true || credsMissing(w)) ? 'prompt' : 'start';
}

/** Why a stopped container's start asks first; the vault reason wins. */
export function startPromptReason(w: StaleFlags): 'env' | 'creds' {
  return w.envStale ? 'env' : 'creds';
}

type CredsWorkspace = StaleFlags;

/** The `creds` recreate's wording; not being behind the gateway leads, then a missing link, then a missing broker token. */
export function credsRecreateCopy(w: CredsWorkspace): { title: string; note: string; start: string } {
  if (w.gatewayMissing !== true) return linkCopy(w);
  if (!w.awsEnvMissing && !w.githubEnvMissing) return { title: GATEWAY_TITLE, note: GATEWAY_NOTE, start: GATEWAY_NOTE };
  const rest = credsCopyFor(w);
  return { title: GATEWAY_TITLE, note: `${GATEWAY_NOTE} ${rest.note}`, start: `${GATEWAY_NOTE} ${rest.start}` };
}

function linkCopy(w: CredsWorkspace): { title: string; note: string; start: string } {
  if (w.linkMissing !== true) return brokerTokenCopy(w);
  if (!w.awsEnvMissing && !w.githubEnvMissing && !w.sharedNetwork && !w.brokerTokenMissing) return { title: LINK_TITLE, note: LINK_NOTE, start: LINK_NOTE };
  const rest = brokerTokenCopy(w);
  return { title: LINK_TITLE, note: `${LINK_NOTE} ${rest.note}`, start: `${LINK_NOTE} ${rest.start}` };
}

function brokerTokenCopy(w: CredsWorkspace): { title: string; note: string; start: string } {
  if (w.brokerTokenMissing !== true) return otherCredsCopy(w);
  if (!w.awsEnvMissing && !w.githubEnvMissing && !w.sharedNetwork) {
    return { title: BROKER_TOKEN_TITLE, note: BROKER_TOKEN_NOTE, start: BROKER_TOKEN_START };
  }
  const rest = otherCredsCopy(w);
  return { title: BROKER_TOKEN_TITLE, note: `${BROKER_TOKEN_NOTE} ${rest.note}`, start: `${BROKER_TOKEN_NOTE} ${rest.start}` };
}

function otherCredsCopy(w: CredsWorkspace): { title: string; note: string; start: string } {
  if (w.sharedNetwork === true && !w.awsEnvMissing && !w.githubEnvMissing) {
    return { title: 'Recreate to leave the shared network', note: SHARED_NETWORK_NOTE, start: `${SHARED_NETWORK_NOTE} A recreate gives it its own network.` };
  }
  const copy = credsCopyFor(w);
  if (w.sharedNetwork !== true) return copy;
  return { title: copy.title, note: `${copy.note} ${SHARED_NETWORK_ALSO}`, start: `${copy.start} ${SHARED_NETWORK_ALSO}` };
}

/** `githubEnvMissing`: the container predates the git/gh wiring every container gets at create. */
function credsCopyFor(w: CredsWorkspace): { title: string; note: string; start: string } {
  const on = [w.awsEnvMissing && 'AWS roles', w.githubEnvMissing && 'GitHub access'].filter(Boolean).join(' and ') || 'AWS roles';
  const note = `This container was created before ${on}.`;
  return { title: `Recreate to use ${on}`, note, start: `${note} ${on === 'GitHub access' ? 'It works' : 'They work'} after a recreate.` };
}

/** The start dialog's reason line. */
export function startPromptNote(w: CredsWorkspace): string {
  return startPromptReason(w) === 'env' ? 'Env changed since this container was created.' : credsRecreateCopy(w).start;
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

/** A GitHub access change can make a recreate due again, so its banner comes back. */
export function undismissEnv(prev: Set<string>, id: string): Set<string> {
  if (!prev.has(id)) return prev;
  const next = new Set(prev);
  next.delete(id);
  return next;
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
