// Terminal image links: Claude Code prints `[image] <path> (<size>)` when it
// can't draw an image (xterm.js has no kitty graphics). Clicking that line
// opens the image in a browser tab, popped out into its own window.

import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launch, activePane } from './_helpers.js';

// A 1×1 transparent PNG.
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

for (const wrap of [false, true]) test(`Clicking an [image] line opens the image in a popped-out browser tab${wrap ? ' (line wraps)' : ''}`, async () => {
  test.setTimeout(90_000);
  // A long path makes the line soft-wrap onto a second terminal row.
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-img-'));
  const deep = wrap ? path.join(dir, 'a-rather-long-directory-name-so-the-line-wraps', 'and-another-one-for-good-measure') : dir;
  mkdirSync(deep, { recursive: true });
  const file = path.join(deep, 'pixel.png');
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

    // The pop-out renderer (?popout=<id>); a browser tab's native view is a page too.
    const findPop = (): Page | undefined => app.windows().find((w) => w.url().includes('popout='));
    await window.evaluate(() => ((globalThis as { __fleetLinkDebug?: unknown[] }).__fleetLinkDebug = []));
    // xterm resolves links on hover (async): rest the pointer on the text, then click.
    const box = (await line.boundingBox())!;
    await window.mouse.move(box.x + 4, box.y + box.height / 2);
    await window.mouse.move(box.x + 24, box.y + box.height / 2, { steps: 5 });
    await window.waitForTimeout(500);
    await window.mouse.click(box.x + 24, box.y + box.height / 2);
    let pop: Page | undefined;
    try {
      await expect.poll(() => (pop = findPop()) !== undefined, { timeout: 10_000 }).toBe(true);
    } catch (err) {
      const at = await window.evaluate(
        ([x, y]) => {
          const el = document.elementFromPoint(x!, y!);
          const screen = document.querySelector('.terminal-pane:not([aria-hidden="true"]) .xterm-screen');
          const rect = screen?.getBoundingClientRect();
          return {
            el: el ? `${el.tagName}.${el.className}` : null,
            pointer: !!screen?.classList.contains('xterm-cursor-pointer'),
            screen: rect ? { y: rect.y, h: rect.height } : null,
            debug: (globalThis as { __fleetLinkDebug?: unknown[] }).__fleetLinkDebug
          };
        },
        [box.x + 24, box.y + box.height / 2]
      );
      const rowText = await rows.innerText();
      throw new Error(
        `no pop-out window. at=${JSON.stringify(at)} box=${JSON.stringify(box)} windows=${JSON.stringify(app.windows().map((w) => w.url()))} rows=${JSON.stringify(rowText.slice(-300))}\n${String(err)}`
      );
    }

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
