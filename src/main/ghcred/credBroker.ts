// Decides whether a container workspace gets a GitHub token from the desktop
// sign-in (D207–D213). Pure: the transport (credServer.ts) supplies the caller's
// workspace id, which it derives from the socket or bearer, never from the body.
import type { WorkspaceTokenResult } from '../identity/identityService.js';

export const MAX_BODY = 8192;
export const RATE_PER_MIN = 30;
export const MAX_INFLIGHT = 4;
const WINDOW_MS = 60_000;

export interface CredBrokerDeps {
  /** Read on every request, so the opt-in applies without a recreate (D210). */
  manifest(id: string): Promise<{ kind: string; githubSignIn?: boolean } | null>;
  workspaceToken(): Promise<WorkspaceTokenResult>;
  /** One line per request; never carries the token. */
  log(line: { workspaceId: string; repo: string | null; status: number; expiresAt?: string }): void;
  now?: () => number;
}

export interface CredReply {
  status: number;
  body?: Record<string, unknown>;
}

const REFUSAL: Record<Exclude<WorkspaceTokenResult, { ok: true }>['reason'], CredReply> = {
  'signed-out': { status: 403, body: { error: 'GitHub sign-in: not signed in' } },
  'not-github-app': { status: 403, body: { error: 'GitHub sign-in: not a GitHub App sign-in' } },
  unavailable: { status: 503, body: { error: 'GitHub sign-in: token refresh failing' } }
};

/** `{ owner?, repositories? }`; the repository is only logged (D209). */
function parseBody(raw: string): { repo: string | null } | null {
  if (raw.length > MAX_BODY) return null;
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const { owner, repositories } = o as { owner?: unknown; repositories?: unknown };
  if (owner !== undefined && typeof owner !== 'string') return null;
  if (repositories !== undefined && !(Array.isArray(repositories) && repositories.every((r) => typeof r === 'string'))) return null;
  const first = (repositories as string[] | undefined)?.[0];
  return { repo: first ? (owner ? `${owner}/${first}` : first).slice(0, 140) : null };
}

export class CredBroker {
  private readonly now: () => number;
  private readonly recent = new Map<string, number[]>();
  private readonly inflight = new Map<string, number>();

  constructor(private readonly deps: CredBrokerDeps) {
    this.now = deps.now ?? Date.now;
  }

  async handle(workspaceId: string, rawBody: string): Promise<CredReply> {
    const parsed = parseBody(rawBody);
    const repo = parsed?.repo ?? null;
    const reply = await this.decide(workspaceId, parsed);
    const expiresAt = reply.status === 200 ? (reply.body?.expiresAt as string) : undefined;
    this.deps.log({ workspaceId, repo, status: reply.status, ...(expiresAt ? { expiresAt } : {}) });
    return reply;
  }

  private async decide(id: string, parsed: { repo: string | null } | null): Promise<CredReply> {
    if (!parsed) return { status: 400, body: { error: 'malformed request' } };
    const m = await this.deps.manifest(id);
    if (!m || m.kind !== 'container') return { status: 403, body: { error: 'not a container workspace' } };
    if (m.githubSignIn !== true) return { status: 204 };
    if (!this.admit(id)) return { status: 429, body: { error: 'too many requests' } };
    this.inflight.set(id, (this.inflight.get(id) ?? 0) + 1);
    try {
      const r = await this.deps.workspaceToken();
      if (!r.ok) return REFUSAL[r.reason];
      return { status: 200, body: { token: r.token, expiresAt: new Date(r.expiresAt).toISOString() } };
    } finally {
      const n = (this.inflight.get(id) ?? 1) - 1;
      if (n > 0) this.inflight.set(id, n);
      else this.inflight.delete(id);
    }
  }

  private admit(id: string): boolean {
    if ((this.inflight.get(id) ?? 0) >= MAX_INFLIGHT) return false;
    const now = this.now();
    const times = (this.recent.get(id) ?? []).filter((t) => now - t < WINDOW_MS);
    if (times.length >= RATE_PER_MIN) {
      this.recent.set(id, times);
      return false;
    }
    times.push(now);
    this.recent.set(id, times);
    return true;
  }
}
