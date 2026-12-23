// AwsSsoApi over the AWS SDK. Error messages are built here from the error
// name only, so no token, secret or credential can reach them.

import { CreateTokenCommand, RegisterClientCommand, SSOOIDCClient, StartDeviceAuthorizationCommand } from '@aws-sdk/client-sso-oidc';
import { GetRoleCredentialsCommand, SSOClient } from '@aws-sdk/client-sso';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { AwsSsoError, type AwsSsoApi, type AwsSsoErrorKind, type OidcClient } from './ssoApi.js';
import type { AwsCredentials } from './types.js';

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const SCOPES = ['sso:account:access'];
const TIMEOUT_MS = 30_000;

const KIND_BY_NAME: Record<string, AwsSsoErrorKind> = {
  AuthorizationPendingException: 'pending',
  SlowDownException: 'slow-down',
  ExpiredTokenException: 'expired',
  InvalidGrantException: 'invalid-grant',
  InvalidClientException: 'invalid-client',
  UnauthorizedClientException: 'invalid-client',
  AccessDeniedException: 'denied',
  UnauthorizedException: 'unauthorized',
  ForbiddenException: 'forbidden',
  ResourceNotFoundException: 'forbidden',
  TooManyRequestsException: 'network',
  ThrottlingException: 'network',
  Throttling: 'network',
  InternalServerException: 'network',
  TimeoutError: 'network',
  RequestTimeout: 'network'
};

const MESSAGES: Record<AwsSsoErrorKind, string> = {
  pending: 'Waiting for sign-in.',
  'slow-down': 'Waiting for sign-in.',
  expired: 'The AWS sign-in expired.',
  'invalid-grant': 'AWS refused the sign-in.',
  'invalid-client': 'AWS refused the app registration.',
  denied: 'The sign-in was denied.',
  unauthorized: 'AWS refused the sign-in token.',
  forbidden: "You don't have access to that account and permission set.",
  network: "Couldn't reach AWS.",
  unexpected: 'AWS returned an unexpected error.'
};

export function toAwsSsoError(err: unknown): AwsSsoError {
  if (err instanceof AwsSsoError) return err;
  const e = (err ?? {}) as { name?: unknown; code?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const name = typeof e.name === 'string' && /^[A-Za-z]{1,64}$/.test(e.name) ? e.name : null;
  const status = typeof e.$metadata?.httpStatusCode === 'number' ? e.$metadata.httpStatusCode : null;
  let kind: AwsSsoErrorKind = (name && KIND_BY_NAME[name]) || 'unexpected';
  if (kind === 'unexpected' && (status === null || status >= 500 || status === 429)) kind = 'network';
  return new AwsSsoError(kind, name ? `${MESSAGES[kind]} (${name})` : MESSAGES[kind], name);
}

function required<T>(v: T | undefined | null, what: string): T {
  if (v === undefined || v === null || v === '') throw new AwsSsoError('unexpected', `AWS returned no ${what}.`);
  return v;
}

async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw toAwsSsoError(err);
  }
}

export function createAwsSsoApi(now: () => number = Date.now): AwsSsoApi {
  const oidc = new Map<string, SSOOIDCClient>();
  const sso = new Map<string, SSOClient>();
  const oidcFor = (region: string): SSOOIDCClient => {
    let c = oidc.get(region);
    if (!c) oidc.set(region, (c = new SSOOIDCClient({ region, requestHandler: { requestTimeout: TIMEOUT_MS } })));
    return c;
  };
  const ssoFor = (region: string): SSOClient => {
    let c = sso.get(region);
    if (!c) sso.set(region, (c = new SSOClient({ region, requestHandler: { requestTimeout: TIMEOUT_MS } })));
    return c;
  };
  const clientArgs = (c: OidcClient) => ({ clientId: c.clientId, clientSecret: c.clientSecret });

  return {
    registerClient: (region) =>
      call(async () => {
        const r = await oidcFor(region).send(new RegisterClientCommand({ clientName: 'claude-fleet', clientType: 'public', scopes: SCOPES }));
        return {
          clientId: required(r.clientId, 'client id'),
          clientSecret: required(r.clientSecret, 'client secret'),
          clientSecretExpiresAt: required(r.clientSecretExpiresAt, 'client expiry') * 1000,
          region
        };
      }),
    startDeviceAuthorization: (region, client, startUrl) =>
      call(async () => {
        const r = await oidcFor(region).send(new StartDeviceAuthorizationCommand({ ...clientArgs(client), startUrl }));
        return {
          deviceCode: required(r.deviceCode, 'device code'),
          userCode: required(r.userCode, 'user code'),
          verificationUri: required(r.verificationUri, 'verification URL'),
          verificationUriComplete: r.verificationUriComplete || null,
          expiresAt: now() + required(r.expiresIn, 'code expiry') * 1000,
          intervalMs: Math.max(1, r.interval ?? 5) * 1000
        };
      }),
    createToken: (region, client, req) =>
      call(async () => {
        const r = await oidcFor(region).send(
          new CreateTokenCommand(
            req.grant === 'device'
              ? { ...clientArgs(client), grantType: DEVICE_GRANT, deviceCode: req.deviceCode }
              : { ...clientArgs(client), grantType: 'refresh_token', refreshToken: req.refreshToken }
          )
        );
        const t = { accessToken: required(r.accessToken, 'access token'), expiresAt: now() + required(r.expiresIn, 'token expiry') * 1000 };
        return r.refreshToken ? { ...t, refreshToken: r.refreshToken } : t;
      }),
    getRoleCredentials: (region, accessToken, accountId, roleName) =>
      call(async () => {
        const r = await ssoFor(region).send(new GetRoleCredentialsCommand({ accessToken, accountId, roleName }));
        const c = required(r.roleCredentials, 'credentials');
        return {
          accessKeyId: required(c.accessKeyId, 'access key'),
          secretAccessKey: required(c.secretAccessKey, 'secret key'),
          sessionToken: required(c.sessionToken, 'session token'),
          expiration: required(c.expiration, 'credential expiry')
        };
      }),
    callerArn: (region, creds: AwsCredentials) =>
      call(async () => {
        const sts = new STSClient({
          region,
          credentials: { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey, sessionToken: creds.sessionToken },
          requestHandler: { requestTimeout: TIMEOUT_MS }
        });
        try {
          return required((await sts.send(new GetCallerIdentityCommand({}))).Arn, 'caller ARN');
        } finally {
          sts.destroy();
        }
      })
  };
}
