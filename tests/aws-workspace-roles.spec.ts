// Workspace AWS roles UI, mock backend: the form picker saves roles through
// aws:setWorkspaceRoles, and the rail's AWS section switches the default.
// No AWS traffic: sign-in is never configured.
import { test, expect, type Page } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { launch } from './_helpers.js';

const T = { timeout: 10_000 };

function rolesOf(userDataDir: string, name: string): string[] | undefined {
  const dir = path.join(userDataDir, 'state');
  for (const id of readdirSync(dir)) {
    try {
      const m = JSON.parse(readFileSync(path.join(dir, id, 'workspace.json'), 'utf8'));
      if (m.name === name) return m.awsRoles;
    } catch {
      /* not a manifest dir */
    }
  }
  throw new Error(`no manifest named ${name}`);
}

function putRole(page: Page, name: string, account: string): Promise<unknown> {
  return page.evaluate(
    ([n, a]) =>
      (window as unknown as { api: { aws: { putRole(r: unknown): Promise<unknown> } } }).api.aws.putRole({
        name: n,
        roleArn: `arn:aws:iam::${a}:role/fleet-ws-${n}`,
        region: 'us-east-1',
        durationSec: 3600
      }),
    [name, account]
  );
}

test('Workspace form picker saves AWS roles; the rail switches the default and adds a role', async () => {
  const { app, window, userDataDir } = await launch({ CLAUDE_FLEET_MOCK: '1' });
  try {
    await expect(window.locator('.top-strip')).toBeVisible(T);
    await putRole(window, 'tf-plan-dev', '222233334444');
    await putRole(window, 'ro-prd', '444455556666');

    await window.locator('.top-strip').getByRole('button', { name: 'Add workspace' }).click(T);
    await window.getByLabel('Workspace name').fill('aws-ws');
    const picker = window.locator('.aws-roles-field');
    await picker.getByRole('button', { name: 'Add tf-plan-dev' }).click(T);
    await picker.getByRole('button', { name: 'Add ro-prd' }).click(T);
    await expect(picker.locator('.aws-chip.on').first()).toContainText('tf-plan-dev');
    await picker.getByRole('button', { name: 'Make ro-prd the default' }).click(T);
    await expect(picker.locator('.aws-chip.on').first()).toContainText('ro-prd');
    await picker.getByRole('button', { name: 'Remove tf-plan-dev' }).click(T);
    await picker.getByRole('button', { name: 'Add tf-plan-dev' }).click(T);
    await window.getByRole('button', { name: 'Create & start' }).click(T);
    await expect(window.getByRole('tab', { name: 'New' })).toBeHidden(T);
    await expect.poll(() => rolesOf(userDataDir, 'aws-ws'), T).toEqual(['ro-prd', 'tf-plan-dev']);

    await window.locator('.ws-chip', { hasText: 'aws-ws' }).click(T);
    const section = window.locator('.aws-section');
    await expect(section).toBeVisible(T);
    await expect(section.locator('.aws-session')).toHaveText('not set up');
    const tf = section.getByRole('radio', { name: /tf-plan-dev/ });
    await expect(section.getByRole('radio', { name: /ro-prd/ })).toHaveAttribute('aria-checked', 'true');
    await tf.click(T);
    await expect(tf).toHaveAttribute('aria-checked', 'true', T);
    await expect(section.locator('.aws-row').first()).toContainText('tf-plan-dev');
    await expect.poll(() => rolesOf(userDataDir, 'aws-ws'), T).toEqual(['tf-plan-dev', 'ro-prd']);

    await putRole(window, 'logs-stg', '333344445555');
    await section.getByRole('button', { name: '+ Add role' }).click(T);
    await section.getByRole('menuitem', { name: /logs-stg/ }).click(T);
    await expect(section.getByRole('radio', { name: /logs-stg/ })).toBeVisible(T);
    await expect.poll(() => rolesOf(userDataDir, 'aws-ws'), T).toEqual(['tf-plan-dev', 'ro-prd', 'logs-stg']);

    await section.getByRole('button', { name: 'Manage…' }).click(T);
    const form = window.locator('.aws-roles-field');
    await expect(form).toBeVisible(T);
    await expect(form.locator('.aws-chip.on')).toHaveCount(3);
  } finally {
    await app.close();
  }
});
