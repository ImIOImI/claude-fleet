// The app's one AwsSsoService, wired to the real vault, config.json and AWS SDK.

import * as vault from '../vault.js';
import { getAwsSettings, setAwsSignInSettings } from '../config.js';
import { createAwsSsoApi } from './ssoClients.js';
import { AwsSsoService } from './ssoService.js';

let instance: AwsSsoService | null = null;

export function getAwsSsoService(): AwsSsoService {
  instance ??= new AwsSsoService({
    vault,
    api: createAwsSsoApi(),
    settings: getAwsSettings,
    saveSettings: setAwsSignInSettings
  });
  return instance;
}
