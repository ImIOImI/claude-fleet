import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { awsConfigEnv, renderAwsConfig, withKeyLock, writeAwsFiles } from './configWriter.js';

const r = (name: string, region = 'us-east-1') => ({ name, roleArn: 'arn:aws:iam::123456789012:role/x', region, durationSec: 3600 });

it('renders the header alone for no roles', () => {
  expect(renderAwsConfig([])).toBe('# Written by claude-fleet. Edits are overwritten.\n');
});

it('renders the first role as [default], then every profile', () => {
  expect(renderAwsConfig([r('tf-plan-dev'), r('ro', 'eu-west-1')])).toBe(
    [
      '# Written by claude-fleet. Edits are overwritten.',
      '[default]',
      'credential_process = node /fleet/mcp/aws-cred.cjs tf-plan-dev',
      'region = us-east-1',
      '',
      '[profile tf-plan-dev]',
      'credential_process = node /fleet/mcp/aws-cred.cjs tf-plan-dev',
      'region = us-east-1',
      '',
      '[profile ro]',
      'credential_process = node /fleet/mcp/aws-cred.cjs ro',
      'region = eu-west-1',
      ''
    ].join('\n')
  );
});

let dir: string | null = null;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

it('writes the helper and the config', async () => {
  dir = mkdtempSync(join(tmpdir(), 'aws-cfg-'));
  const mcp = join(dir, 'mcp', 'W1');
  await writeAwsFiles(mcp, [r('a')], { tcpPort: 7071 });
  expect(readFileSync(join(mcp, 'aws-config'), 'utf8')).toContain('[profile a]');
  expect(readFileSync(join(mcp, 'aws-cred.cjs'), 'utf8')).toContain('host.docker.internal:7071');
  await writeAwsFiles(mcp, [], { tcpPort: 7071 });
  expect(readFileSync(join(mcp, 'aws-config'), 'utf8')).not.toContain('[default]');
});

it('withKeyLock serializes per key and survives a failure', async () => {
  const order: string[] = [];
  const slow = withKeyLock('k', async () => {
    await new Promise((res) => setTimeout(res, 20));
    order.push('first');
    throw new Error('boom');
  });
  const second = withKeyLock('k', async () => {
    order.push('second');
    return 2;
  });
  await expect(slow).rejects.toThrow('boom');
  await expect(second).resolves.toBe(2);
  expect(order).toEqual(['first', 'second']);
});

it('sets AWS_CONFIG_FILE unless the workspace env already does', () => {
  expect(awsConfigEnv({ FOO: '1' })).toEqual(['AWS_CONFIG_FILE=/fleet/mcp/aws-config']);
  expect(awsConfigEnv({ AWS_CONFIG_FILE: '/x' })).toEqual([]);
});
