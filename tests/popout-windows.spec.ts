// Pop-out windows (D234, D235): a tab moves into its own window and back
// without its session being restarted.

import { test, expect } from '@playwright/test';
import { launch, activePane } from './_helpers.js';

test('Pop-out round trip: the tab moves to a window, the chip counts it, closing returns it', async () => {
  test.setTimeout(90_000);
  const { app, window } = await launch({ CLAUDE_FLEET_MOCK: '1' });
  try {
    await window.locator('.ws-chip', { hasText: 'mock-alpha' }).click();
    const strip = activePane(window).locator('.session-tab-strip');
    await expect(strip.locator('.session-tab')).toHaveCount(1);
    await strip.getByRole('button', { name: 'New session' }).click();
    await expect(strip.locator('.session-tab')).toHaveCount(2);
    const tabId = await window.evaluate(async () => {
      const ws = (await window.api.workspace.list()).find((w: { name: string }) => w.name === 'mock-alpha')!;
      return (await window.api.sessions.read(ws.id)).sessions[1].id as string;
    });

    const popup = app.waitForEvent('window');
    await strip.locator('.session-tab').nth(1).getByRole('button', { name: /Actions for/ }).click();
    await window.getByRole('menuitem', { name: /Open in new window/ }).click();
    const pop = await popup;
    await expect(pop.locator('.session-tab')).toHaveCount(1);
    await expect(pop.locator('.session-tab')).toContainText('session 2');
    await expect(pop.locator('.xterm-rows')).toContainText('mock terminal', { timeout: 15_000 });
    await expect(strip.locator('.session-tab')).toHaveCount(1);
    await expect(window.locator('.ws-chip', { hasText: 'mock-alpha' })).toContainText('1 in a window');

    const state = await pop.evaluate(() => window.api.windows.list());
    expect(state.windows).toEqual([{ windowId: state.selfWindowId, workspaceId: expect.any(String), tabs: [tabId] }]);

    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.close(), state.selfWindowId!);
    await expect(strip.locator('.session-tab')).toHaveCount(2);
    await expect(window.locator('.ws-chip', { hasText: 'mock-alpha' })).not.toContainText('in a window');
    const inv = await window.evaluate(async () => {
      const ws = (await window.api.workspace.list()).find((w: { name: string }) => w.name === 'mock-alpha')!;
      return (await window.api.sessions.read(ws.id)).sessions.map((s: { id: string }) => s.id);
    });
    expect(inv).toContain(tabId);
  } finally {
    await app.close();
  }
});
