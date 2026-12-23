// aws:* IPC payloads (Settings → Account → AWS). Main imports them type-only,
// the renderer via FleetApi. Tokens, client secrets, device codes and
// credentials never appear here.

export interface AwsStatus {
  /** The four sign-in settings are set and valid. */
  configured: boolean;
  /** The vault is usable; false ⇒ the sign-in lasts until the app quits. */
  persisted: boolean;
  signedIn: boolean;
  /** Identity Center username (the base role's session name). */
  username: string | null;
  /** Epoch ms the Identity Center session ends, when known. */
  sessionExpiresAt: number | null;
  notice: string | null;
}

export interface AwsSignInStart {
  userCode: string;
  verificationUri: string;
  /** The same page with the code filled in, when Identity Center provides one. */
  verificationUriComplete: string | null;
  expiresAt: number;
  intervalMs: number;
}

export type AwsSignInPoll =
  | { state: 'pending'; intervalMs: number }
  | { state: 'done'; status: AwsStatus }
  | { state: 'error'; message: string };

/** The fields aws:putSettings accepts. */
export interface AwsSignInSettings {
  startUrl: string;
  ssoRegion: string;
  baseAccountId: string;
  basePermissionSet: string;
}

export interface AwsRoleView {
  name: string;
  roleArn: string;
  region: string;
  durationSec: number;
}

/** aws:getSettings: the sign-in settings plus the role catalog. */
export interface AwsSettingsView extends AwsSignInSettings {
  roles: AwsRoleView[];
}

/** Push `aws:changed`. */
export interface AwsChange {
  cause: 'sign-in' | 'token-refreshed' | 'sign-out' | 'expired' | 'roles';
}
