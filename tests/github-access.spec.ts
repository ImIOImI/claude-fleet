// Workspace GitHub access UI, mock backend: Settings → Account → GitHub App
// renders and validates; the form saves access; the rail shows it. No GitHub
// traffic: the App is never saved.
import { test, expect } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { launch } from './_helpers.js';

const T = { timeout: 10_000 };

function accessOf(userDataDir: string, name: string): unknown {
  const dir = path.join(userDataDir, 'state');
  for (const id of readdirSync(dir)) {
    try {
      const m = JSON.parse(readFileSync(path.join(dir, id, 'workspace.json'), 'utf8'));
      if (m.name === name) return m.githubAccess;
    } catch {
      /* not a manifest dir */
    }
  }
  throw new Error(`no manifest named ${name}`);
}

test('Settings › Account › GitHub App renders and validates the draft', async () => {
  const { app, window } = await launch({ CLAUDE_FLEET_MOCK: '1' });
  try {
    await window.locator('.top-strip .settings-btn').click(T);
    await window.locator('.modal-tab', { hasText: 'Account' }).click(T);
    const gh = window.locator('.gh-app');
    await expect(gh.locator('.settings-section-header')).toHaveText('GitHub App', T);
    await expect(gh).toContainText('Install the App on every owner');
    const save = gh.getByRole('button', { name: 'Save', exact: true });
    await expect(save).toBeDisabled();
    await gh.locator('#gh-app-id').fill('abc');
    await save.click(T);
    await expect(gh.locator('.error-text')).toContainText('App ID is a number', T);
    await gh.locator('#gh-app-id').fill('123456');
    await gh.locator('#gh-app-key').fill('not a key');
    await save.click(T);
    await expect(gh.locator('.error-text')).toContainText('PEM', T);
  } finally {
    await app.close();
  }
});

test('Workspace form saves GitHub access; the rail shows it; Manage… reopens the form', async () => {
  const { app, window, userDataDir } = await launch({ CLAUDE_FLEET_MOCK: '1' });
  try {
    await expect(window.locator('.top-strip')).toBeVisible(T);
    await window.locator('.top-strip').getByRole('button', { name: 'Add workspace' }).click(T);
    await window.getByLabel('Workspace name').fill('gh-ws');
    const field = window.locator('.gh-access-field');
    await expect(field).toContainText('GITHUB_TOKEN and GH_TOKEN are removed');
    const input = field.getByLabel('Add repository');
    await input.fill('octo/*');
    await field.getByRole('button', { name: 'Add', exact: true }).click(T);
    await expect(field.locator('.error-text')).toContainText('Wildcards', T);
    await input.fill('Octo-Org/API');
    await input.press('Enter');
    await input.fill('https://github.com/octo-org/web.git');
    await field.getByRole('button', { name: 'Add', exact: true }).click(T);
    await expect(field.locator('.gh-repo-chip')).toHaveCount(2, T);
    await field.getByRole('button', { name: 'Remove octo-org/web' }).click(T);
    await input.fill('octo-org/web');
    await input.press('Enter');
    await expect(field.getByLabel('GitHub access level')).toHaveValue('write');
    await field.getByLabel('GitHub access level').selectOption('write-prs');
    await window.getByRole('button', { name: 'Create & start' }).click(T);
    await expect(window.getByRole('tab', { name: 'New' })).toBeHidden(T);
    await expect
      .poll(() => accessOf(userDataDir, 'gh-ws'), T)
      .toEqual({ repositories: ['octo-org/api', 'octo-org/web'], level: 'write-prs' });

    await window.locator('.ws-chip', { hasText: 'gh-ws' }).click(T);
    const section = window.locator('.gh-section');
    await expect(section).toBeVisible(T);
    await expect(section.locator('.gh-level')).toHaveText('Write + PRs & issues');
    await expect(section.locator('.gh-repo')).toHaveText(['octo-org/api', 'octo-org/web']);
    await expect(section).toContainText('0 tokens in the last hour', T);
    await expect(section).toContainText('not used yet');
    await expect(section).toContainText("The GitHub App isn't set up");

    await section.getByRole('button', { name: 'Manage…' }).click(T);
    const form = window.locator('.gh-access-field');
    await expect(form).toBeVisible(T);
    await expect(form.locator('.gh-repo-chip')).toHaveCount(2);
    await expect(form.getByLabel('GitHub access level')).toHaveValue('write-prs');
  } finally {
    await app.close();
  }
});
