// `aws-cred.cjs`: the AWS CLI/SDK `credential_process` for a container
// workspace. One `fleet/awsCredentials` request over the workspace's MCP
// listener (transport: ../mcpHelperRpc.ts), print the reply, exit.

import { MCP_HELPER_UNREACHABLE, renderMcpRpcJs } from '../mcpHelperRpc.js';

export const AWS_CREDENTIALS_METHOD = 'fleet/awsCredentials';
export const AWS_CRED_UNREACHABLE = MCP_HELPER_UNREACHABLE;
export const AWS_CRED_TIMEOUT = 'claude-fleet: claude-fleet did not answer the AWS credential request within 30 s.';

export function renderCredHelperScript(tcpPort: number): string {
  const rpc = renderMcpRpcJs({
    tcpPort,
    timeoutEnv: 'CLAUDE_FLEET_AWS_CRED_TIMEOUT_MS',
    connectEnv: 'CLAUDE_FLEET_AWS_CRED_CONNECT_MS',
    timeoutMessage: AWS_CRED_TIMEOUT,
    failedMessage: 'claude-fleet: AWS credential request failed.'
  });
  return `'use strict';
// claude-fleet AWS credential_process helper (see credHelperScript.ts). Written by claude-fleet.
${rpc}
function fail(msg) {
  process.stderr.write(msg + '\\n');
  process.exit(1);
}

const profile = process.argv[2] || '';
if (!profile) fail('claude-fleet: usage: aws-cred.cjs <profile>');

mcpRpc(${JSON.stringify(AWS_CREDENTIALS_METHOD)}, { profile }).then(
  (result) => {
    process.stdout.write(JSON.stringify(result) + '\\n');
    process.exit(0);
  },
  (err) => fail(err.message)
);
`;
}
