// Network access UI, mock backend (no gateway): a fake gatekeeper ask pops the
// popup (internet and local variants); Allow stores a temporary grant the
// form's Network access section counts down and revokes; policy changes apply
// live with no Save.
import { test, expect, type Page } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { activePane, callTestIpc, launch } from './_helpers.js';

const T = { timeout: 10_000 };

function manifestOf(userDataDir: string, name: string): Record<string, unknown> {
  const dir = path.join(userDataDir, 'state');
  for (const id of readdirSync(dir)) {
    try {
      const m = JSON.parse(readFileSync(path.join(dir, id, 'workspace.json'), 'utf8'));
      if (m.name === name) return m;
    } catch {
      /* not a manifest dir */
    }
  }
  throw new Error(`no manifest named ${name}`);
}

async function createWorkspace(window: Page, name: string): Promise<void> {
  await window.locator('.top-strip').getByRole('button', { name: 'Add workspace' }).click(T);
  await window.getByLabel('Workspace name').fill(name);
  const field = window.locator('.net-access-field');
  await expect(field).toContainText('Configured model endpoints are always allowed.');
  await field.getByRole('radiogroup', { name: 'This workspace: Internet' }).getByRole('radio', { name: 'Ask' }).click(T);
  await window.getByRole('button', { name: 'Create & start' }).click(T);
  await expect(window.getByRole('tab', { name: 'New' })).toBeHidden(T);
}

test('A network ask pops up; Allow stores a grant the form counts down and revokes; policy applies live', async () => {
  test.setTimeout(90_000);
  const { app, window, userDataDir } = await launch({ CLAUDE_FLEET_MOCK: '1', CLAUDE_FLEET_E2E: '1' });
  try {
    await expect(window.locator('.top-strip')).toBeVisible(T);
    await createWorkspace(window, 'net-ws');
    await expect.poll(() => (manifestOf(userDataDir, 'net-ws').network as { workspace?: { internet?: string } } | undefined)?.workspace?.internet, T).toBe('ask');
    const id = manifestOf(userDataDir, 'net-ws').id as string;

    const asked = callTestIpc<string | null>(app, '__test:networkAsk', [
      { workspaceId: id, subject: 'containers', destination: 'pypi.org:443', addresses: ['151.101.0.223'], category: 'internet' }
    ]);
    const popup = window.locator('.modal.gh-req.net-req');
    await expect(popup).toBeVisible(T);
    await expect(popup).toContainText('launched by net-ws wants to connect to');
    await expect(popup.locator('.net-req-dest')).toContainText('pypi.org:443');
    await expect(popup.locator('.net-req-dest')).toContainText('HTTPS · 151.101.0.223 · internet');
    await expect(popup).toContainText('None given. The connection was made without asking first.');
    await expect(popup).toContainText(/The connection waits [12]:\d\d more/);
    await expect(popup.getByRole('radio', { name: '1 hour' })).toHaveAttribute('aria-checked', 'true');
    await expect(popup.getByRole('radio', { name: 'Forever' })).toBeEnabled();
    await expect(popup.getByLabel('the whole internet')).toBeVisible();
    await expect(popup).toContainText('PyPI host group');
    await popup.getByRole('radio', { name: '15 min' }).click(T);
    await popup.getByRole('button', { name: 'Allow for 15 min' }).click(T);
    await expect(popup).toBeHidden(T);
    expect(await asked).toBe('allow');
    const grants = manifestOf(userDataDir, 'net-ws').networkGrants as Array<Record<string, unknown>>;
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ subject: 'containers', patterns: ['pypi.org:443'] });

    // A local destination: caution style, no Forever, exact address only; Deny refuses.
    const denied = callTestIpc<string | null>(app, '__test:networkAsk', [
      { workspaceId: id, subject: 'workspace', destination: '10.0.20.10:11434', addresses: ['10.0.20.10'], category: 'local' }
    ]);
    const lan = window.locator('.modal.gh-req.net-req.local');
    await expect(lan).toBeVisible(T);
    await expect(lan.locator('.net-req-warn')).toContainText("This is outside the container's network.");
    await expect(lan.getByRole('radio', { name: 'Forever' })).toBeDisabled();
    await expect(lan.getByRole('radio', { name: '15 min' })).toHaveAttribute('aria-checked', 'true');
    await expect(lan.locator('.gh-req-scope input')).toHaveCount(1);
    await expect(lan.getByRole('button', { name: 'Allow for 15 min' })).toHaveClass(/caution/);
    await lan.getByRole('button', { name: 'Deny' }).click(T);
    expect(await denied).toBe('deny');

    // The agent's tool: reason shown; a denial is remembered.
    const viaTool = callTestIpc<{ granted: boolean; message?: string }>(app, '__test:networkRequest', [
      id,
      { destination: 'registry.npmjs.org:443', for: 'workspace', reason: 'install the lockfile' }
    ]);
    await expect(popup).toBeVisible(T);
    await expect(popup).toContainText('install the lockfile');
    await popup.getByRole('button', { name: 'Deny' }).click(T);
    expect(await viaTool).toEqual({ granted: false, message: 'claude-fleet: you denied access to registry.npmjs.org:443.' });

    // The edit form: the grant counts down; × revokes; policy flips apply without Save.
    const group = window.locator('.ws-chip-group', { hasText: 'net-ws' });
    // The chip menu re-renders when the workspace list refreshes; reopen until the click lands.
    await expect(async () => {
      if (!(await window.locator('.ws-chip-menu').isVisible())) await group.locator('.ws-chip-menu-trigger').click({ timeout: 2_000 });
      await window.locator('.ws-chip-menu').getByRole('menuitem', { name: 'Edit…' }).click({ timeout: 2_000 });
    }).toPass(T);
    const field = window.locator('.net-access-field');
    const temp = field.locator('.net-grant.tmp');
    await expect(temp).toHaveCount(1, T);
    await expect(temp).toContainText('pypi.org:443');
    await expect(temp.locator('.gh-exp.tmp')).toHaveText(/1[45]m left/);
    await temp.getByRole('button', { name: 'Revoke pypi.org:443 now' }).click(T);
    await expect(field.locator('.net-grant.tmp')).toHaveCount(0, T);
    await expect.poll(() => manifestOf(userDataDir, 'net-ws').networkGrants, T).toBeUndefined();

    await field.getByRole('radiogroup', { name: 'This workspace: Your computer and local network' }).getByRole('radio', { name: 'Ask' }).click(T);
    await expect.poll(() => (manifestOf(userDataDir, 'net-ws').network as { workspace: { local: string } }).workspace.local, T).toBe('ask');
    const input = field.getByLabel('New destination', { exact: true });
    await input.fill('not a pattern');
    await field.getByRole('button', { name: 'Add', exact: true }).click(T);
    await expect(field.locator('.error-text')).toContainText('host:port', T);
    await input.fill('10.0.20.0/24');
    await input.press('Enter');
    await expect(field.locator('.net-grant[data-pattern="10.0.20.0/24"]')).toBeVisible(T);
    await field.getByRole('radio', { name: 'Direct' }).click(T);
    await expect(field.locator('.gh-caution')).toContainText('Direct gives this workspace full network access', T);
    await expect.poll(() => (manifestOf(userDataDir, 'net-ws').network as { mode: string; allow: unknown[] }), T).toMatchObject({ mode: 'direct', allow: [{ pattern: '10.0.20.0/24' }] });
    await field.getByRole('radio', { name: 'Filtered' }).click(T);
    await expect.poll(() => (manifestOf(userDataDir, 'net-ws').network as { mode: string }).mode, T).toBe('filtered');
    await window.getByRole('button', { name: 'Cancel' }).click(T);
    await expect(field).toBeHidden(T);

    // The browser tab's status line shows the gateway policy and opens the form at Network access.
    await window.locator('.ws-chip', { hasText: 'net-ws' }).click(T);
    const pane = activePane(window);
    await pane.locator('.session-tab-strip').getByRole('button', { name: 'New tab menu' }).click(T);
    await window.getByRole('menuitem', { name: /New browser tab/ }).click(T);
    await expect(pane.locator('.browser-status-policy')).toHaveText(/network policy: internet ask · local ask · 1 allowed destination\s*Network access…/, T);
    await pane.getByRole('button', { name: 'Network access…' }).click(T);
    await expect(window.locator('.net-access-field')).toBeVisible(T);
  } finally {
    await app.close();
  }
});
