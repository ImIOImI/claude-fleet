// Settings › Account › AWS, mock backend. No AWS traffic: Sign in is never
// clicked, and status({ refresh }) only calls AWS when a sign-in is saved.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { launch } from './_helpers.js';

test('Settings › Account › AWS: sign-in settings validate, save, and enable Sign in', async () => {
  const { app, window, userDataDir } = await launch({ CLAUDE_FLEET_MOCK: '1' });
  const T = { timeout: 10_000 };
  try {
    await window.locator('.top-strip .settings-btn').click(T);
    await window.locator('.modal-tab', { hasText: 'Account' }).click(T);
    const aws = window.locator('.aws-account');
    const signIn = aws.getByRole('button', { name: 'Sign in to AWS' });
    await expect(signIn).toBeDisabled(T);

    await aws.locator('#aws-startUrl').fill('https://d-1234567890.awsapps.com/start');
    await aws.locator('#aws-ssoRegion').fill('us-east-1');
    await aws.locator('#aws-baseAccountId').fill('1234');
    await aws.locator('#aws-basePermissionSet').fill('FleetWorkspaceBase');
    await aws.getByRole('button', { name: 'Save sign-in settings' }).click(T);
    await expect(aws.locator('.error-text')).toContainText('12-digit', T);

    await aws.locator('#aws-baseAccountId').fill('111122223333');
    await aws.getByRole('button', { name: 'Save sign-in settings' }).click(T);
    await expect(signIn).toBeEnabled(T);
    await expect(aws.locator('.error-text')).toHaveCount(0);

    const cfg = JSON.parse(readFileSync(path.join(userDataDir, 'config.json'), 'utf8'));
    expect(cfg.aws).toEqual({
      startUrl: 'https://d-1234567890.awsapps.com/start',
      ssoRegion: 'us-east-1',
      baseAccountId: '111122223333',
      basePermissionSet: 'FleetWorkspaceBase',
      roles: []
    });
  } finally {
    await app.close();
  }
});
