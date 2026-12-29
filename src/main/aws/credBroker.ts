// Answers `fleet/awsCredentials` for a container workspace: authorize the
// profile against the manifest and catalog at call time, then sts:AssumeRole
// with the base session's credentials. Spec: workspace-aws-roles-design.md.

import { AwsSignInNeededError, type AwsBaseSessionSource, type AwsCredentials, type AwsRoleEntry } from './types.js';

export interface AssumeRoleInput {
  roleArn: string;
  roleSessionName: string;
  sourceIdentity: string;
  durationSeconds: number;
  region: string;
  credentials: AwsCredentials;
}

export type AssumeRoleFn = (input: AssumeRoleInput) => Promise<AwsCredentials>;

export interface BrokerWorkspace {
  id: string;
  name: string;
  kind: string;
  awsRoles?: string[];
}

export interface BrokerLogEntry {
  workspaceId: string;
  profile: string;
  outcome: 'issued' | 'cached' | 'refused' | 'denied' | 'sign-in-needed' | 'error';
  expiresAt?: number;
  /** AWS error code, for 'denied' and 'error'. */
  code?: string;
  /** A short reported lifetime (set_credential_lifetime) was applied. */
  reportedSeconds?: number;
}

export interface CredBrokerDeps {
  baseSource: AwsBaseSessionSource;
  assumeRole: AssumeRoleFn;
  readWorkspace: (id: string) => Promise<BrokerWorkspace | null>;
  readCatalog: () => Promise<{ roles: AwsRoleEntry[]; basePermissionSet: string }>;
  log?: (e: BrokerLogEntry) => void;
  /** An active short test lifetime in seconds, or null: only the reported Expiration changes (STS can't go below 15 min or revoke). */
  reportedLifetimeSeconds?: (workspaceId: string) => number | null;
  /** AssumeRole was denied: the errors-table row. */
  onDenied?: (e: { workspaceId: string; profile: string; code: string }) => void;
  onSignInNeeded?: () => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The `credential_process` reply. */
export interface CredentialProcessOutput {
  Version: 1;
  AccessKeyId: string;
  SecretAccessKey: string;
  SessionToken: string;
  Expiration: string;
}

export interface ProfileUsage {
  lastUsedAt: number | null;
  credsExpireAt: number | null;
}

/** A refusal whose message is the one line the helper prints. */
export class AwsCredError extends Error {
  constructor(
    message: string,
    /** Already logged by the step that threw it when not 'refused'. */
    readonly outcome: 'refused' | 'denied' | 'sign-in-needed' = 'refused'
  ) {
    super(message);
    this.name = 'AwsCredError';
  }
}

export const MSG_SIGN_IN = 'claude-fleet: AWS sign-in needed. Sign in from Settings → Account → AWS, then retry.';
export const MSG_NOT_CONTAINER = 'claude-fleet: AWS roles are only available in container workspaces.';
export const msgNotAssigned = (p: string): string =>
  `claude-fleet: role "${p}" isn't assigned to this workspace. Add it under Edit workspace → AWS roles.`;
export const msgDenied = (p: string, code: string, permissionSet: string): string =>
  `claude-fleet: AWS refused role "${p}": ${code}. Check that the role trusts the ${permissionSet || 'base'} permission set.`;

/** Reuse cached credentials until this close to expiry. */
export const CACHE_MARGIN_MS = 5 * 60_000;
export const RETRY_DELAYS_MS = [250, 500, 1000];

const DENIED_CODES = new Set(['AccessDenied', 'AccessDeniedException']);
const RETRYABLE_CODES = new Set([
  'Throttling', 'ThrottlingException', 'RequestLimitExceeded', 'TooManyRequestsException', 'RequestThrottled',
  'TimeoutError', 'RequestTimeout', 'RequestTimeoutException', 'ServiceUnavailable', 'InternalFailure', 'InternalError',
  'NetworkingError', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH'
]);
const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** STS RoleSessionName / SourceIdentity charset, max 64. */
export function cleanStsName(s: string): string {
  return s.replace(/[^\w+=,.@-]/g, '-').slice(0, 64);
}

export function roleSessionName(workspaceName: string): string {
  return cleanStsName(`fleet-${workspaceName}`);
}

/** The AWS error name only; AWS message text never reaches the container or a log. */
function errorCode(err: unknown): string {
  const e = err as { name?: unknown; code?: unknown; Code?: unknown };
  for (const v of [e?.Code, e?.code, e?.name]) {
    if (typeof v === 'string' && /^[A-Za-z][\w.]{0,63}$/.test(v) && v !== 'Error') return v;
  }
  return 'UnknownError';
}

export class AwsCredBroker {
  private readonly cache = new Map<string, AwsCredentials>();
  private readonly inFlight = new Map<string, Promise<AwsCredentials>>();
  private readonly usage = new Map<string, ProfileUsage>();
  /** Bumped by forget(): an AssumeRole that started before it must not refill the cache. */
  private epoch = 0;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: CredBrokerDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** `callerId` is the listener's workspace; `params` is the untrusted request body. */
  async credentials(callerId: string, params: unknown): Promise<CredentialProcessOutput> {
    const raw = (params as { profile?: unknown } | null)?.profile;
    const valid = typeof raw === 'string' && PROFILE_RE.test(raw);
    // An invalid profile is echoed into the refusal and the log, so bound and clean it first.
    const profile = valid ? raw : String(raw ?? '').replace(/[^\w.-]/g, '?').slice(0, 64);
    try {
      if (!valid) throw new AwsCredError(msgNotAssigned(profile));
      const ws = await this.deps.readWorkspace(callerId);
      if (!ws || ws.kind !== 'container') throw new AwsCredError(MSG_NOT_CONTAINER);
      if (!ws.awsRoles?.includes(profile)) throw new AwsCredError(msgNotAssigned(profile));
      const catalog = await this.deps.readCatalog();
      const role = catalog.roles.find((r) => r.name === profile);
      if (!role) throw new AwsCredError(msgNotAssigned(profile));

      let base;
      try {
        base = await this.deps.baseSource.baseSession();
      } catch (err) {
        if (err instanceof AwsSignInNeededError) {
          this.deps.onSignInNeeded?.();
          this.log({ workspaceId: callerId, profile, outcome: 'sign-in-needed' });
          throw new AwsCredError(MSG_SIGN_IN, 'sign-in-needed');
        }
        throw err;
      }

      const key = `${callerId}\0${profile}\0${role.roleArn}`;
      const hit = this.cache.get(key);
      let creds: AwsCredentials;
      let outcome: BrokerLogEntry['outcome'];
      if (hit && hit.expiration - this.now() > CACHE_MARGIN_MS) {
        creds = hit;
        outcome = 'cached';
      } else {
        const epoch = this.epoch;
        let p = this.inFlight.get(key);
        outcome = p ? 'cached' : 'issued';
        if (!p) {
          const started = this.assume(role, ws, base, catalog.basePermissionSet).finally(() => {
            if (this.inFlight.get(key) === started) this.inFlight.delete(key);
          });
          p = started;
          this.inFlight.set(key, p);
        }
        creds = await p;
        if (epoch === this.epoch) this.cache.set(key, creds);
      }
      this.usage.set(`${callerId}\0${profile}`, { lastUsedAt: this.now(), credsExpireAt: creds.expiration });
      const short = this.deps.reportedLifetimeSeconds?.(callerId) ?? null;
      const reported = short !== null ? Math.min(creds.expiration, this.now() + short * 1000) : creds.expiration;
      this.log({ workspaceId: callerId, profile, outcome, expiresAt: creds.expiration, ...(reported < creds.expiration ? { reportedSeconds: short! } : {}) });
      return {
        Version: 1,
        AccessKeyId: creds.accessKeyId,
        SecretAccessKey: creds.secretAccessKey,
        SessionToken: creds.sessionToken,
        Expiration: new Date(reported).toISOString()
      };
    } catch (err) {
      if (err instanceof AwsCredError) {
        if (err.outcome === 'refused') this.log({ workspaceId: callerId, profile, outcome: 'refused' });
        throw err;
      }
      const code = errorCode(err);
      this.log({ workspaceId: callerId, profile, outcome: 'error', code });
      // AwsSsoError (base session) messages are built from the error name only, so they're safe to show.
      if ((err as { name?: unknown })?.name === 'AwsSsoError' && err instanceof Error) {
        throw new AwsCredError(`claude-fleet: AWS sign-in error: ${err.message}`);
      }
      throw new AwsCredError(`claude-fleet: AWS error for role "${profile}": ${code}.`);
    }
  }

  private async assume(
    role: AwsRoleEntry,
    ws: BrokerWorkspace,
    base: { credentials: AwsCredentials; username: string },
    permissionSet: string
  ): Promise<AwsCredentials> {
    const input: AssumeRoleInput = {
      roleArn: role.roleArn,
      roleSessionName: roleSessionName(ws.name),
      sourceIdentity: cleanStsName(base.username),
      durationSeconds: role.durationSec,
      region: role.region,
      credentials: base.credentials
    };
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.deps.assumeRole(input);
      } catch (err) {
        const code = errorCode(err);
        if (DENIED_CODES.has(code)) {
          this.deps.onDenied?.({ workspaceId: ws.id, profile: role.name, code });
          this.log({ workspaceId: ws.id, profile: role.name, outcome: 'denied', code });
          throw new AwsCredError(msgDenied(role.name, code, permissionSet), 'denied');
        }
        if (!RETRYABLE_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) throw err;
        await this.sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  private log(e: BrokerLogEntry): void {
    try {
      this.deps.log?.(e);
    } catch {
      /* logging never fails a request */
    }
  }

  /** Last successful use and credential expiry, for the rail. */
  profileUsage(workspaceId: string, profile: string): ProfileUsage {
    return this.usage.get(`${workspaceId}\0${profile}`) ?? { lastUsedAt: null, credsExpireAt: null };
  }

  /** Drop cached credentials: everything (sign-out) or one workspace (removed). */
  forget(workspaceId?: string): void {
    this.epoch++;
    for (const map of [this.cache, this.usage, this.inFlight] as Map<string, unknown>[]) {
      for (const k of [...map.keys()]) if (workspaceId === undefined || k.startsWith(`${workspaceId}\0`)) map.delete(k);
    }
  }
}
