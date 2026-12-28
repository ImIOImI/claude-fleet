// Require TLS in the Network access section, mock backend: per-subject
// Allow plain / Require TLS, the model endpoint's automatic exemption, and
// user exemptions added and removed live (D284, D285, D290).
import { test, expect, type Page } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { launch } from './_helpers.js';

const T = { timeout: 10_000 };

type Subject = { tls?: string; tlsExempt?: Array<{ pattern: string; note?: string; addedAt?: number }> };

function networkOf(userDataDir: string, name: string): { workspace: Subject; containers: Subject } {
  const dir = path.join(userDataDir, 'state');
  for (const id of readdirSync(dir)) {
    try {
      const m = JSON.parse(readFileSync(path.join(dir, id, 'workspace.json'), 'utf8'));
      if (m.name === name) return m.network;
    } catch {
      /* not a manifest dir */
    }
  }
  throw new Error(`no manifest named ${name}`);
}

async function openEdit(window: Page, name: string): Promise<void> {
  const group = window.locator('.ws-chip-group', { hasText: name });
  await expect(async () => {
    if (!(await window.locator('.ws-chip-menu').isVisible())) await group.locator('.ws-chip-menu-trigger').click({ timeout: 2_000 });
    await window.locator('.ws-chip-menu').getByRole('menuitem', { name: 'Edit…' }).click({ timeout: 2_000 });
  }).toPass(T);
}

test('Require TLS: per-subject toggle, automatic model endpoint row, exemptions apply live', async () => {
  test.setTimeout(90_000);
  const { app, window, userDataDir } = await launch({ CLAUDE_FLEET_MOCK: '1', CLAUDE_FLEET_E2E: '1' });
  try {
    await expect(window.locator('.top-strip')).toBeVisible(T);
    await window.evaluate(() =>
      (window as unknown as { api: { endpoints: { save(i: unknown): Promise<unknown> } } }).api.endpoints.save({ name: 'corp-qwen', baseUrl: 'http://10.0.20.10:11434', modelId: 'qwen3-coder:30b' })
    );

    await window.locator('.top-strip').getByRole('button', { name: 'Add workspace' }).click(T);
    await window.getByLabel('Workspace name').fill('tls-ws');
    await window.getByRole('button', { name: 'Model' }).click(T);
    await window.getByRole('option', { name: /corp-qwen/ }).click(T);

    const field = window.locator('.net-access-field');
    const ws = field.locator('.net-subject[data-subject="workspace"]');
    const ctr = field.locator('.net-subject[data-subject="containers"]');
    await expect(ws).toContainText("Require TLS refuses http:// and tunnels that don't start a TLS handshake.");
    await expect(ws).toContainText('Model endpoint 10.0.20.10:11434 stays reachable over plain HTTP.');
    await expect(ws.getByRole('radiogroup', { name: 'This workspace: Unencrypted traffic' }).getByRole('radio', { name: 'Allow plain' })).toHaveAttribute('aria-checked', 'true');
    const auto = ws.locator('.net-grant.auto[data-pattern="10.0.20.10:11434"]');
    await expect(auto).toContainText('Model endpoint (automatic)');
    await expect(auto.getByRole('button')).toHaveCount(0);
    await expect(ctr.locator('.net-grant.auto[data-pattern="10.0.20.10:11434"]')).toBeVisible();

    await ctr.getByRole('radiogroup', { name: 'Containers it launches: Unencrypted traffic' }).getByRole('radio', { name: 'Require TLS' }).click(T);
    await expect(ctr.locator('.net-grant.auto')).toContainText('plain HTTP allowed');
    await window.getByRole('button', { name: 'Create & start' }).click(T);
    await expect(window.getByRole('tab', { name: 'New' })).toBeHidden(T);
    await expect.poll(() => networkOf(userDataDir, 'tls-ws').containers.tls, T).toBe('require');
    expect(networkOf(userDataDir, 'tls-ws').workspace.tls).toBe('allow-plain');

    await openEdit(window, 'tls-ws');
    await expect(ctr.getByRole('radiogroup', { name: 'Containers it launches: Unencrypted traffic' }).getByRole('radio', { name: 'Require TLS' })).toHaveAttribute('aria-checked', 'true', T);
    const input = ctr.getByLabel('Containers it launches: New exemption');
    await input.fill('http://deb.debian.org');
    await ctr.getByRole('button', { name: 'Exempt' }).click(T);
    await expect(ctr.locator('.error-text')).toContainText('host:port', T);
    await input.fill('deb.debian.org:80');
    await ctr.getByLabel('Containers it launches: Exemption note').fill('apt mirrors');
    await input.press('Enter');
    const row = ctr.locator('.net-grant[data-pattern="deb.debian.org:80"]');
    await expect(row).toContainText('apt mirrors · plain HTTP allowed', T);
    await expect.poll(() => networkOf(userDataDir, 'tls-ws').containers.tlsExempt?.map((e) => [e.pattern, e.note]), T).toEqual([['deb.debian.org:80', 'apt mirrors']]);
    expect(networkOf(userDataDir, 'tls-ws').containers.tlsExempt?.[0].addedAt).toBeGreaterThan(0);

    await ws.getByRole('radiogroup', { name: 'This workspace: Unencrypted traffic' }).getByRole('radio', { name: 'Require TLS' }).click(T);
    await expect.poll(() => networkOf(userDataDir, 'tls-ws').workspace.tls, T).toBe('require');

    await row.getByRole('button', { name: 'Remove deb.debian.org:80' }).click(T);
    await expect(row).toBeHidden(T);
    await expect.poll(() => networkOf(userDataDir, 'tls-ws').containers.tlsExempt, T).toEqual([]);
    await window.getByRole('button', { name: 'Cancel' }).click(T);
  } finally {
    await app.close();
  }
});
