// The AWS calls AwsSsoService makes, as injectable seams. Pure; the SDK-backed
// implementations are in ssoClients.ts.

import type { AwsCredentials } from './types.js';

export interface OidcClient {
  clientId: string;
  clientSecret: string;
  /** Epoch ms. */
  clientSecretExpiresAt: number;
  /** The region it was registered in; a client is only valid there. */
  region: string;
}

export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  /** Epoch ms. */
  expiresAt: number;
  intervalMs: number;
}

export interface OidcToken {
  accessToken: string;
  /** Epoch ms. */
  expiresAt: number;
  refreshToken?: string;
}

export type TokenRequest = { grant: 'device'; deviceCode: string } | { grant: 'refresh'; refreshToken: string };

export interface AwsSsoApi {
  registerClient(region: string): Promise<OidcClient>;
  startDeviceAuthorization(region: string, client: OidcClient, startUrl: string): Promise<DeviceAuthorization>;
  createToken(region: string, client: OidcClient, req: TokenRequest): Promise<OidcToken>;
  getRoleCredentials(region: string, accessToken: string, accountId: string, roleName: string): Promise<AwsCredentials>;
  /** sts:GetCallerIdentity signed with `creds`; returns the caller ARN. */
  callerArn(region: string, creds: AwsCredentials): Promise<string>;
}

/**
 * - `pending` / `slow-down`: device flow, keep polling.
 * - `expired`: the device code or the refresh token expired.
 * - `invalid-grant` / `invalid-client` / `denied`: refused; sign in again.
 * - `unauthorized`: the access token was refused.
 * - `forbidden`: the user can't use that account / permission set.
 * - `network`: transient (network, throttling, 5xx).
 */
export type AwsSsoErrorKind =
  | 'pending'
  | 'slow-down'
  | 'expired'
  | 'invalid-grant'
  | 'invalid-client'
  | 'denied'
  | 'unauthorized'
  | 'forbidden'
  | 'network'
  | 'unexpected';

/** Messages never contain a token, secret or credential. */
export class AwsSsoError extends Error {
  readonly kind: AwsSsoErrorKind;
  /** The AWS error name, e.g. InvalidGrantException; only [A-Za-z] characters. */
  readonly code: string | null;
  constructor(kind: AwsSsoErrorKind, message: string, code: string | null = null) {
    super(message);
    this.name = 'AwsSsoError';
    this.kind = kind;
    this.code = code;
  }
}
