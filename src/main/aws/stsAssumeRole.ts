// AssumeRoleFn over the AWS SDK. The broker owns retries, so the client makes one attempt.

import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import type { AssumeRoleFn } from './credBroker.js';

const TIMEOUT_MS = 10_000;

export function createStsAssumeRole(): AssumeRoleFn {
  return async (input) => {
    const sts = new STSClient({
      region: input.region,
      maxAttempts: 1,
      credentials: {
        accessKeyId: input.credentials.accessKeyId,
        secretAccessKey: input.credentials.secretAccessKey,
        sessionToken: input.credentials.sessionToken
      },
      requestHandler: { requestTimeout: TIMEOUT_MS }
    });
    try {
      const r = await sts.send(
        new AssumeRoleCommand({
          RoleArn: input.roleArn,
          RoleSessionName: input.roleSessionName,
          SourceIdentity: input.sourceIdentity || undefined,
          DurationSeconds: input.durationSeconds
        })
      );
      const c = r.Credentials;
      if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken || !c.Expiration) {
        throw Object.assign(new Error('AssumeRole returned no credentials'), { name: 'NoCredentials' });
      }
      return {
        accessKeyId: c.AccessKeyId,
        secretAccessKey: c.SecretAccessKey,
        sessionToken: c.SessionToken,
        expiration: c.Expiration.getTime()
      };
    } finally {
      sts.destroy();
    }
  };
}
