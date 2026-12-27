// Workspace GitHub access UI, mock backend: Settings → Account's client secret
// field validates, saves write-only and clears; the form saves access; the rail
// shows it. No GitHub traffic: nobody signs in.
import { test, expect } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { callTestIpc, launch } from './_helpers.js';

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

test('Workspace form saves GitHub access rules; the rail shows them; Manage… reopens the form', async () => {
  const { app, window, userDataDir } = await launch({ CLAUDE_FLEET_MOCK: '1' });
  try {
    await expect(window.locator('.top-strip')).toBeVisible(T);
    await window.locator('.top-strip').getByRole('button', { name: 'Add workspace' }).click(T);
    await window.getByLabel('Workspace name').fill('gh-ws');
    const field = window.locator('.gh-access-field');
    await expect(field).toContainText('Changes apply at once, with no recreate');
    await expect(field).toContainText("git and gh can't get tokens yet", T);
    // The toggle's input is visually hidden; click its label.
    const flip = (name: string) => field.getByLabel(name).locator('xpath=..').click(T);
    const input = field.getByLabel('New pattern');
    await input.fill('oc*/x');
    await field.getByRole('button', { name: 'Add', exact: true }).click(T);
    await expect(field.locator('.error-text')).toContainText('never in the owner', T);
    await input.fill('Octo-Org/*');
    await flip('New rule private');
    await input.press('Enter');
    await input.fill('https://github.com/octo-org/api.git');
    await field.getByLabel('New rule access').selectOption('write-ci');
    await expect(field.locator('.gh-caution')).toHaveText("Lets this workspace change CI workflows, which run with the repository's secrets.", T);
    await field.getByLabel('New rule access').selectOption('write-prs');
    await expect(field.locator('.gh-caution')).toHaveCount(0);
    await field.getByRole('button', { name: 'Add', exact: true }).click(T);
    await expect(field.locator('tr.gh-rule')).toHaveCount(2, T);
    await expect(field.locator('tr.gh-rule').first()).toContainText('always');

    // Both toggles off blocks Save until one is back on.
    await flip('octo-org/api public');
    await flip('octo-org/api private');
    await expect(field.locator('.error-text')).toContainText('Turn on Public or Private for octo-org/api', T);
    const create = window.getByRole('button', { name: 'Create & start' });
    await expect(create).toBeDisabled();
    await flip('octo-org/api private');
    await expect(field.getByLabel('octo-org/api private')).toBeChecked();
    await expect(create).toBeEnabled();

    await field.getByRole('radio', { name: 'Deny' }).click(T);
    await create.click(T);
    await expect(window.getByRole('tab', { name: 'New' })).toBeHidden(T);
    const rule = (pattern: string, o: Record<string, unknown>) => ({ pattern, public: true, private: true, level: 'write', expiresAt: null, ...o });
    await expect
      .poll(() => accessOf(userDataDir, 'gh-ws'), T)
      .toEqual({ rules: [rule('octo-org/*', { private: false }), rule('octo-org/api', { public: false, level: 'write-prs' })], requests: 'deny' });

    await window.locator('.ws-chip', { hasText: 'gh-ws' }).click(T);
    const section = window.locator('.gh-section');
    await expect(section).toBeVisible(T);
    await expect(section.locator('.gh-repo')).toHaveCount(2);
    await expect(section.locator('.gh-repo').first()).toContainText('octo-org/*');
    await expect(section).toContainText('0 tokens in the last hour', T);
    await expect(section).toContainText("GitHub sign-in isn't set up");

    await section.getByRole('button', { name: 'Manage…' }).click(T);
    const form = window.locator('.gh-access-field');
    await expect(form).toBeVisible(T);
    await expect(form.locator('tr.gh-rule')).toHaveCount(2);
    await expect(form.getByLabel('octo-org/api access')).toHaveValue('write-prs');
    await expect(form.getByRole('radio', { name: 'Deny' })).toHaveAttribute('aria-checked', 'true');
  } finally {
    await app.close();
  }
});

function idOf(userDataDir: string, name: string): string {
  const dir = path.join(userDataDir, 'state');
  for (const id of readdirSync(dir)) {
    try {
      if (JSON.parse(readFileSync(path.join(dir, id, 'workspace.json'), 'utf8')).name === name) return id;
    } catch {
      /* not a manifest dir */
    }
  }
  throw new Error(`no manifest named ${name}`);
}

test('An agent access request pops up; Allow grants a temporary rule the form shows and can revoke', async () => {
  const { app, window, userDataDir } = await launch({ CLAUDE_FLEET_MOCK: '1', CLAUDE_FLEET_E2E: '1' });
  try {
    await expect(window.locator('.top-strip')).toBeVisible(T);
    await window.locator('.top-strip').getByRole('button', { name: 'Add workspace' }).click(T);
    await window.getByLabel('Workspace name').fill('req-ws');
    const field = window.locator('.gh-access-field');
    await field.getByLabel('New pattern').fill('acme/api');
    await field.getByRole('button', { name: 'Add', exact: true }).click(T);
    await window.getByRole('button', { name: 'Create & start' }).click(T);
    await expect(window.getByRole('tab', { name: 'New' })).toBeHidden(T);
    await expect.poll(() => accessOf(userDataDir, 'req-ws'), T).toBeTruthy();
    const id = idOf(userDataDir, 'req-ws');

    const asked = callTestIpc<{ granted: boolean; expiresAt?: number | null; message?: string }>(app, '__test:githubAsk', [
      id,
      { repo: 'Acme/Web', level: 'write', op: 'git push', reason: 'route tables for the peering change' }
    ]);
    const popup = window.locator('.modal.gh-req');
    await expect(popup).toBeVisible(T);
    await expect(popup).toContainText('req-ws');
    await expect(popup.locator('.gh-req-repo')).toContainText('acme/web');
    await expect(popup.locator('.gh-req-repo')).toContainText('git push · write');
    await expect(popup).toContainText('route tables for the peering change');
    await expect(popup).toContainText(/The command times out in [45]:\d\d/);
    await expect(popup.getByRole('radio', { name: '1 hour' })).toHaveAttribute('aria-checked', 'true');
    await popup.getByRole('radio', { name: 'Write + PRs + CI' }).click(T);
    await expect(popup.locator('.gh-caution')).toHaveText("Lets this workspace change CI workflows, which run with the repository's secrets.", T);
    await popup.getByRole('radio', { name: 'Write', exact: true }).click(T);
    await expect(popup.locator('.gh-caution')).toHaveCount(0);
    await popup.getByRole('radio', { name: '15 min' }).click(T);
    await popup.getByRole('button', { name: 'Allow for 15 min' }).click(T);
    await expect(popup).toBeHidden(T);
    const out = await asked;
    expect(out.granted).toBe(true);
    expect(typeof out.expiresAt).toBe('number');

    const access = accessOf(userDataDir, 'req-ws') as { rules: Array<Record<string, unknown>> };
    expect(access.rules.map((r) => r.pattern)).toEqual(['acme/web', 'acme/api']);
    expect(access.rules[0]).toMatchObject({ level: 'write', public: true, private: true, expiresAt: out.expiresAt });

    await window.locator('.ws-chip', { hasText: 'req-ws' }).click(T);
    await window.locator('.gh-section').getByRole('button', { name: 'Manage…' }).click(T);
    const form = window.locator('.gh-access-field');
    const temp = form.locator('tr.gh-rule.tmp');
    await expect(temp).toHaveCount(1, T);
    await expect(temp.locator('.gh-exp.tmp')).toHaveText(/1[45]m left/);
    await temp.getByRole('button', { name: 'Revoke acme/web now' }).click(T);
    await expect(form.locator('tr.gh-rule.tmp')).toHaveCount(0, T);
    await expect
      .poll(() => (accessOf(userDataDir, 'req-ws') as { rules: Array<{ pattern: string }> }).rules.map((r) => r.pattern), T)
      .toEqual(['acme/api']);

    // A denial refuses and is remembered.
    const denied = callTestIpc<{ granted: boolean; message?: string }>(app, '__test:githubAsk', [id, { repo: 'acme/secret' }]);
    await expect(popup).toBeVisible(T);
    await popup.getByRole('button', { name: 'Deny' }).click(T);
    expect(await denied).toEqual({ granted: false, message: 'claude-fleet: you denied access to acme/secret.' });
    expect(await callTestIpc(app, '__test:githubAsk', [id, { repo: 'acme/secret' }])).toEqual({
      granted: false,
      message: 'claude-fleet: you denied access to acme/secret.'
    });
  } finally {
    await app.close();
  }
});
