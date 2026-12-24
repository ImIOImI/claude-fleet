// Workspace GitHub access UI, mock backend: Settings → Account's client secret
// field validates, saves write-only and clears; the form saves access; the rail
// shows it. No GitHub traffic: nobody signs in.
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

test('Settings › Account: client secret is write-only, and an OAuth client ID gets a notice', async () => {
  const { app, window } = await launch({ CLAUDE_FLEET_MOCK: '1' });
  try {
    await window.locator('.top-strip .settings-btn').click(T);
    await window.locator('.modal-tab', { hasText: 'Account' }).click(T);
    const tab = window.locator('.account-tab');
    const clientId = tab.locator('#setting-github-client-id');
    await clientId.fill('Ov23liOAUTHAPP');
    await tab.locator('.client-id-block').getByRole('button', { name: 'Save', exact: true }).click(T);
    await expect(tab.locator('.gh-client-kind')).toContainText('OAuth App', T);
    await clientId.fill('Iv23liAAZlpUnK5QwwCB');
    await tab.locator('.client-id-block').getByRole('button', { name: 'Save', exact: true }).click(T);
    await expect(tab.locator('.gh-client-kind')).toHaveCount(0, T);

    const block = tab.locator('.client-secret-block');
    const secret = block.locator('#setting-github-client-secret');
    await expect(secret).toHaveAttribute('type', 'password');
    await expect(block.locator('.gh-workspace-readiness')).toContainText('client secret', T);
    const save = block.getByRole('button', { name: 'Save', exact: true });
    await secret.fill('short');
    await expect(block.locator('.error-text')).toContainText("isn't a GitHub client secret", T);
    await expect(save).toBeDisabled();
    const value = '0123456789abcdef0123456789abcdef01234567';
    await secret.fill(value);
    await save.click(T);
    await expect(block.locator('.gh-secret-saved')).toHaveText('Saved', T);
    await expect(secret).toHaveValue('');
    await expect(block.locator('.gh-workspace-readiness')).toContainText('Sign in with GitHub', T);
    expect(await tab.innerText()).not.toContain(value);
    await block.getByRole('button', { name: 'Clear', exact: true }).click(T);
    await expect(block.locator('.gh-secret-saved')).toHaveCount(0, T);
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
    await expect(field).toContainText("git and gh can't get tokens yet", T);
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
    await expect(section).toContainText("GitHub sign-in isn't set up");
    await expect(section.locator('.gh-acting-as')).toHaveCount(0);

    await section.getByRole('button', { name: 'Manage…' }).click(T);
    const form = window.locator('.gh-access-field');
    await expect(form).toBeVisible(T);
    await expect(form.locator('.gh-repo-chip')).toHaveCount(2);
    await expect(form.getByLabel('GitHub access level')).toHaveValue('write-prs');
  } finally {
    await app.close();
  }
});
