import { describe, expect, it } from 'vitest';
import { toAwsSsoError } from './ssoClients.js';
import { AwsSsoError } from './ssoApi.js';

function awsErr(name: string, message: string, status?: number): Error {
  return Object.assign(new Error(message), { name, $metadata: status === undefined ? {} : { httpStatusCode: status } });
}

describe('toAwsSsoError', () => {
  it.each([
    ['AuthorizationPendingException', 400, 'pending'],
    ['SlowDownException', 400, 'slow-down'],
    ['ExpiredTokenException', 400, 'expired'],
    ['InvalidGrantException', 400, 'invalid-grant'],
    ['InvalidClientException', 401, 'invalid-client'],
    ['AccessDeniedException', 400, 'denied'],
    ['UnauthorizedException', 401, 'unauthorized'],
    ['ForbiddenException', 403, 'forbidden'],
    ['TooManyRequestsException', 429, 'network'],
    ['InternalServerException', 500, 'network'],
    ['SomethingNew', 400, 'unexpected'],
    ['SomethingNew', 503, 'network']
  ])('%s (%i) → %s', (name, status, kind) => {
    const e = toAwsSsoError(awsErr(name, 'x', status));
    expect(e.kind).toBe(kind);
    expect(e.code).toBe(name);
  });

  it('treats an error without an HTTP status as a network failure', () => {
    expect(toAwsSsoError(Object.assign(new Error('socket hang up'), { name: 'Error' })).kind).toBe('network');
  });

  it('never echoes the AWS message', () => {
    const e = toAwsSsoError(awsErr('InvalidGrantException', 'refresh token REFRESH-SECRET is invalid', 400));
    expect(e.message).toBe('AWS refused the sign-in. (InvalidGrantException)');
    expect(e.message).not.toContain('REFRESH-SECRET');
  });

  it('drops a name that is not a plain identifier', () => {
    const e = toAwsSsoError(awsErr('Bad name: TOKEN-123', 'x', 400));
    expect(e.code).toBeNull();
    expect(e.message).not.toContain('TOKEN-123');
  });

  it('passes an AwsSsoError through', () => {
    const e = new AwsSsoError('pending', 'p');
    expect(toAwsSsoError(e)).toBe(e);
  });
});
