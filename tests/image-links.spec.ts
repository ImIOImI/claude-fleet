// Terminal image links: Claude Code prints `[image] <path> (<size>)` when it
// can't draw an image (xterm.js has no kitty graphics). Clicking that line
// opens the image in a browser tab, popped out into its own window.

import { test, expect, type Page } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launch, activePane } from './_helpers.js';

// A 1×1 transparent PNG.
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

test('Clicking an [image] line opens the image in a popped-out browser tab', async () => {
  test.setTimeout(90_000);
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'fleet-img-')), 'pixel.png');
  writeFileSync(file, PIXEL);
  const { app, window } = await launch({ CLAUDE_FLEET_MOCK: '1' });
  try {
    await window.locator('.ws-chip', { hasText: 'mock-alpha' }).click();
    const pane = activePane(window);
    const rows = pane.locator('.xterm-rows');
    await expect(rows).toContainText('mock terminal', { timeout: 15_000 });

    await pane.locator('.xterm').click();
    await window.keyboard.type(`echo [image] ${file} (1KB)`);
    await window.keyboard.press('Enter');
    const line = rows.locator(':scope > div', { hasText: /^\[image\] / });
    await expect(line).toHaveCount(1);

    // xterm resolves links on hover; click once the pointer has rested on the text.
    await line.hover({ position: { x: 20, y: 5 } });
    await window.waitForTimeout(300);
    await line.click({ position: { x: 20, y: 5 } });
    // The pop-out renderer (?popout=<id>); a browser tab's native view is a page too.
    let pop: Page | undefined;
    await expect
      .poll(() => (pop = app.windows().find((w) => w.url().includes('popout='))) !== undefined, { timeout: 15_000 })
      .toBe(true);

    const tab = pop!.locator('.session-tab');
    await expect(tab).toHaveCount(1);
    await expect(tab).toHaveClass(/browser/);
    await expect(tab).toContainText('pixel.png');
    await expect(pop!.locator('.browser-status')).toContainText('image read from mock-alpha', { timeout: 15_000 });
    // Chromium's own image document titles the page "<name> (<w>×<h>)": the bytes arrived and decoded.
    await expect(pop!.locator('.browser-status-load')).toContainText('pixel.png (1×1)', { timeout: 15_000 });
  } finally {
    await app.close();
  }
});

test('images:open refuses non-image files and missing paths', async () => {
  const { app, window } = await launch({ CLAUDE_FLEET_MOCK: '1' });
  try {
    await window.locator('.ws-chip', { hasText: 'mock-alpha' }).click();
    const errors = await window.evaluate(async () => {
      const ws = (await window.api.workspace.list()).find((w: { name: string }) => w.name === 'mock-alpha')!;
      const tryOpen = (p: string) => window.api.imageLinks.open(ws.id, p).then(() => 'opened', (e: Error) => e.message);
      return [await tryOpen('/etc/hostname'), await tryOpen('/nope/missing.png')];
    });
    expect(errors[0]).toContain('Not an image file');
    expect(errors[1]).toContain('No such image file');
  } finally {
    await app.close();
  }
});
