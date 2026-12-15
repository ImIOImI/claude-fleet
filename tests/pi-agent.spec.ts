// A local workspace whose agent is Pi: the app spawns `pi` with fleet's
// extension, and the edit form shows and keeps the choice.
//
// With CLAUDE_FLEET_E2E_REAL_PI_ENDPOINT=<url> (and ..._MODEL) it drives a real
// `pi` against a real endpoint instead of the stub, and checks that the turn
// reaches the transcript and the UI. CI only runs the stub.
import { _electron as electron, test, expect } from '@playwright/test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REPO_ROOT, waitForLogEntry } from './_helpers.js';

const realEndpoint = process.env.CLAUDE_FLEET_E2E_REAL_PI_ENDPOINT;
const model = process.env.CLAUDE_FLEET_E2E_REAL_PI_MODEL ?? 'stub-model';

// A native Windows launch of Pi is unsupported (npm only ships a .cmd shim).
test.skip(process.platform === 'win32', 'Pi runs natively on POSIX hosts only');

test('Pi agent: spawns with the fleet extension and survives an edit', async () => {
  test.setTimeout(realEndpoint ? 300_000 : 60_000);
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'fleet-pi-'));
  const root = mkdtempSync(path.join(tmpdir(), 'fleet-pi-root-'));
  const home = realEndpoint ? process.env.HOME! : mkdtempSync(path.join(tmpdir(), 'fleet-pi-home-'));
  const id = '01PIAGENTTESTWS0000000000W';
  const stateDir = path.join(userDataDir, 'state', id);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(root, 'm.py'), 'def add(a, b):\n    return a - b\n');
  writeFileSync(
    path.join(userDataDir, 'endpoints.json'),
    JSON.stringify([{ id: 'ep1', name: 'local-llm', baseUrl: realEndpoint ?? 'http://127.0.0.1:9', modelId: model, contextLength: 65536, hasApiKey: false }])
  );
  writeFileSync(
    path.join(stateDir, 'workspace.json'),
    JSON.stringify({
      id, name: 'pi-test', labels: [], workspaceRoot: root, workspaceSubdir: '', kind: 'local',
      authMode: 'endpoint', endpointId: 'ep1', harness: 'pi',
      env: { plain: {}, secretKeys: [] }, createdAt: Date.now(), lastUsedAt: Date.now()
    })
  );
  const argvFile = path.join(root, 'argv.txt');
  const stub = path.join(root, 'pi');
  writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$@" "dir=$CLAUDE_FLEET_TRANSCRIPT_DIR" > '${argvFile}'\nexec cat\n`);
  chmodSync(stub, 0o755);

  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => k !== 'CLAUDE_FLEET_MOCK')
  ) as Record<string, string>;
  const app = await electron.launch({
    args: [REPO_ROOT, `--user-data-dir=${userDataDir}`],
    cwd: REPO_ROOT,
    env: { ...baseEnv, HOME: home, ...(realEndpoint ? {} : { CLAUDE_FLEET_LOCAL_PI_BIN: stub }) }
  });
  try {
    const window = await app.firstWindow();
    await window.waitForLoadState('domcontentloaded');
    await window.locator('.top-strip').getByRole('button', { name: 'Add workspace' }).click();
    const row = window.locator('.saved-row', { hasText: 'pi-test' });
    await row.locator('.saved-row-header').click();
    await expect(row.getByRole('radio', { name: /^Pi/ })).toBeChecked();
    await row.getByRole('button', { name: 'Resume' }).click();
    const chip = window.locator('.ws-chip', { hasText: 'pi-test' });
    await chip.click();
    await waitForLogEntry(userDataDir, (e) => e.type === 'mapping-learned' && e.workspaceId === id, 15_000);

    // The resume above saved the form: the agent must still be on disk.
    expect(JSON.parse(readFileSync(path.join(stateDir, 'workspace.json'), 'utf8')).harness).toBe('pi');

    if (!realEndpoint) {
      await expect.poll(() => existsSync(argvFile)).toBe(true);
      const argv = readFileSync(argvFile, 'utf8');
      expect(argv).toContain('--session-id\n');
      expect(argv).toContain(path.join(userDataDir, 'pi', 'fleet-extension.mjs'));
      expect(argv).toContain(`--model\n${model}\n`);
      expect(argv).toContain(`dir=${path.join(home, '.claude', 'projects')}`);
      return;
    }

    const term = window.locator('.terminal-pane:not([aria-hidden="true"]) .terminal-host');
    await window.waitForTimeout(8_000);
    await term.click();
    await window.keyboard.type('m.py has a bug. Fix it. Then call the fleet get_config MCP tool and tell me the workspaceId.');
    await window.keyboard.press('Enter');
    await expect.poll(() => readFileSync(path.join(root, 'm.py'), 'utf8'), { timeout: 200_000 }).toContain('a + b');
    // The answer can only come from fleet's MCP server, through the extension.
    await expect(window.locator('body')).toContainText(model);
    const dir = path.join(home, '.claude', 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
    const transcript = () => readdirSync(dir).map((f) => readFileSync(path.join(dir, f), 'utf8')).join('');
    await expect.poll(transcript, { timeout: 90_000 }).toContain(id);
  } finally {
    await app.close();
  }
});
