// Shared AWS types for the sign-in service and the per-workspace credential
// broker (docs/superpowers/specs/2026-12-22-workspace-aws-roles-design.md). Pure.

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /** Epoch ms. */
  expiration: number;
}

/** The base permission set's session. Never leaves main. */
export interface AwsBaseSession {
  credentials: AwsCredentials;
  /** Identity Center username (the base role session name); used as SourceIdentity. */
  username: string;
}

export interface AwsBaseSessionSource {
  /** Throws AwsSignInNeededError when signed out or the Identity Center session ended. */
  baseSession(): Promise<AwsBaseSession>;
}

export class AwsSignInNeededError extends Error {
  constructor(message = 'AWS sign-in needed') {
    super(message);
    this.name = 'AwsSignInNeededError';
  }
}

export interface AwsRoleEntry {
  /** Profile name: ^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$, unique in the catalog. */
  name: string;
  roleArn: string;
  region: string;
  /** 900–3600 (role chaining caps at 1 h). */
  durationSec: number;
}

/** config.json `aws` block. */
export interface AwsSettings {
  startUrl: string;
  ssoRegion: string;
  baseAccountId: string;
  basePermissionSet: string;
  roles: AwsRoleEntry[];
}

export const AWS_ROLE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const AWS_MIN_DURATION_SEC = 900;
export const AWS_MAX_DURATION_SEC = 3600;
