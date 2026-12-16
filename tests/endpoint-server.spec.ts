// Registers an endpoint with start/stop commands through Settings, then starts
// and stops a stand-in model server from the list and from the terminal toolbar.
import { _electron as electron, test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './_helpers.js';

test.skip(process.platform === 'win32', 'the stand-in server uses POSIX shell commands');

test('Model server: configure, start, see it sleep, stop', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-epserver-'));
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const argFile = path.join(dir, 'idle.txt');
  const sleepFile = path.join(dir, 'sleeping');
  const pidFile = path.join(dir, 'pid');
  const script = path.join(dir, 'server.cjs');
  writeFileSync(
    script,
    `const fs = require('fs');
fs.writeFileSync(${JSON.stringify(argFile)}, process.argv[2]);
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
require('http').createServer((q, r) => r.end(JSON.stringify({ is_sleeping: fs.existsSync(${JSON.stringify(sleepFile)}) }))).listen(${port}, '127.0.0.1');`
  );
  const id = '01ENDPOINTSERVERTEST00000W';
  mkdirSync(path.join(dir, 'state', id), { recursive: true });
  writeFileSync(
    path.join(dir, 'endpoints.json'),
    JSON.stringify([{ id: 'ep1', name: 'local', baseUrl: `http://127.0.0.1:${port}`, modelId: 'qwen', hasApiKey: false }])
  );
  writeFileSync(
    path.join(dir, 'state', id, 'workspace.json'),
    JSON.stringify({
      id, name: 'ep-ws', labels: [], workspaceRoot: dir, workspaceSubdir: '', kind: 'local',
      authMode: 'endpoint', endpointId: 'ep1',
      env: { plain: {}, secretKeys: [] }, createdAt: Date.now(), lastUsedAt: Date.now()
    })
  );
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'CLAUDE_FLEET_MOCK')) as Record<string, string>;
  const app = await electron.launch({
    args: [REPO_ROOT, `--user-data-dir=${dir}`],
    cwd: REPO_ROOT,
    env: {
      ...env,
      CLAUDE_FLEET_LOCAL_CLAUDE_BIN: process.execPath,
      CLAUDE_FLEET_LOCAL_CLAUDE_EXTRA_ARGS: path.resolve(import.meta.dirname, 'fixtures', 'claude-stub.js')
    }
  });
  try {
    const window = await app.firstWindow();
    await window.getByRole('button', { name: 'Settings' }).first().click();
    await window.locator('.modal-tab', { hasText: 'Model Endpoints' }).click();
    await expect(window.locator('.endpoint-row')).toBeVisible();
    await expect(window.locator('.endpoint-server')).toHaveCount(0);

    await window.locator('.endpoint-row').getByRole('button', { name: 'Edit' }).click();
    await window.getByLabel('Start command').fill(`'${process.execPath}' '${script}' {idleSeconds} >/dev/null 2>&1 & sleep 1`);
    await window.getByRole('button', { name: 'Update' }).click();
    await expect(window.locator('.error-text')).toContainText('both the start and stop');
    await window.getByLabel('Stop command').fill(`kill $(cat '${pidFile}'); sleep 0.5`);
    await window.getByLabel(/Unload after/).fill('10');
    await window.getByRole('button', { name: 'Update' }).click();

    const inList = window.locator('.endpoint-row .endpoint-server');
    await expect(inList).toHaveText('qwen · stopped');
    await inList.click();
    await expect(inList).toHaveText('qwen · awake', { timeout: 10_000 });
    expect(readFileSync(argFile, 'utf8')).toBe('600');
    await window.getByRole('button', { name: 'Close', exact: true }).first().click();

    await window.locator('.top-strip').getByRole('button', { name: 'Add workspace' }).click();
    const row = window.locator('.saved-row', { hasText: 'ep-ws' });
    await row.locator('.saved-row-header').click();
    await row.getByRole('button', { name: 'Resume' }).click();
    await window.locator('.ws-chip', { hasText: 'ep-ws' }).click();
    writeFileSync(sleepFile, '');
    const inPane = window.locator('.terminal-pane:not([aria-hidden="true"]) .endpoint-server');
    await expect(inPane).toHaveText('qwen · asleep', { timeout: 15_000 });
    await window.screenshot({ path: path.join(tmpdir(), 'fleet-epserver.png') });
    await inPane.click();
    await expect(inPane).toHaveText('qwen · stopped', { timeout: 10_000 });
  } finally {
    await app.close();
    try { process.kill(Number(readFileSync(pidFile, 'utf8'))); } catch { /* already stopped */ }
  }
});
