// Settings › Account › AWS roles catalog, mock backend. No AWS traffic.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { launch } from './_helpers.js';

test('Settings › Account › AWS roles: add, reject invalid, edit, delete', async () => {
  const { app, window, userDataDir } = await launch({ CLAUDE_FLEET_MOCK: '1' });
  const T = { timeout: 10_000 };
  const roles = () => JSON.parse(readFileSync(path.join(userDataDir, 'config.json'), 'utf8')).aws?.roles;
  try {
    await window.locator('.top-strip .settings-btn').click(T);
    await window.locator('.modal-tab', { hasText: 'Account' }).click(T);
    const cat = window.locator('.aws-roles');
    await expect(cat.locator('.aws-roles-empty')).toBeVisible(T);

    await cat.getByRole('button', { name: '+ Add role' }).click(T);
    await cat.getByLabel('Profile name').fill('tf-plan-dev');
    await cat.getByLabel('Role ARN').fill('arn:aws:iam::12345:role/x');
    await cat.getByRole('button', { name: 'Save' }).click(T);
    await expect(cat.locator('.error-text')).toContainText('Invalid role ARN', T);

    await cat.getByLabel('Role ARN').fill('arn:aws:iam::222233334444:role/fleet-ws-tf-plan');
    await cat.getByLabel('Duration').fill('45m');
    await cat.getByRole('button', { name: 'Save' }).click(T);
    const row = cat.locator('tbody tr', { hasText: 'tf-plan-dev' });
    await expect(row).toContainText('45m', T);
    await expect(row).toContainText('unused', T);
    expect(roles()).toEqual([
      { name: 'tf-plan-dev', roleArn: 'arn:aws:iam::222233334444:role/fleet-ws-tf-plan', region: 'us-east-1', durationSec: 2700 }
    ]);

    await row.getByRole('button', { name: 'Edit' }).click(T);
    await cat.getByLabel('Profile name').fill('tf-plan');
    await cat.getByRole('button', { name: 'Save' }).click(T);
    await expect(cat.locator('tbody tr', { hasText: 'tf-plan' })).toHaveCount(1, T);
    expect(roles()[0].name).toBe('tf-plan');

    await cat.locator('tbody tr', { hasText: 'tf-plan' }).getByRole('button', { name: 'Delete' }).click(T);
    await expect(cat.locator('.aws-roles-empty')).toBeVisible(T);
    expect(roles()).toEqual([]);
  } finally {
    await app.close();
  }
});
