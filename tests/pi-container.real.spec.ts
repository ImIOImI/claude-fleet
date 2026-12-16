// REAL-CONTAINER: a container workspace whose agent is Pi.
//
//   docker build -f docker/Dockerfile -t claude-fleet/runner-pi:test .
//   npx playwright test tests/pi-container.real.spec.ts
//
// Skipped unless that image exists. With CLAUDE_FLEET_E2E_REAL_PI_ENDPOINT=<url>
// (and ..._MODEL) it also talks to the model, calls fleet's MCP server, and
// resumes the conversation after the container is recreated.
import { test, expect, type Page } from '@playwright/test';
import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { launch } from './_helpers.js';

const IMAGE = 'claude-fleet/runner-pi:test';
const NAME = 'pi-container-real';
const endpoint = process.env.CLAUDE_FLEET_E2E_REAL_PI_ENDPOINT;
const model = process.env.CLAUDE_FLEET_E2E_REAL_PI_MODEL ?? 'stub-model';
const docker = (cmd: string): string => execSync(`docker ${cmd}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function imageReady(): boolean {
  try {
    docker(`image inspect ${IMAGE}`);
    return true;
  } catch {
    return false;
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const create = (window: Page, spec: Record<string, unknown>): Promise<string> =>
  window.evaluate(async (s) => {
    await (window as any).api.workspace.create(s);
    const list = await (window as any).api.workspace.list();
    return list.find((w: any) => w.id === (s as any).id).containerId;
  }, spec);

test('REAL: Pi runs in a container, sealed off from the server controls', async () => {
  test.skip(!imageReady(), `${IMAGE} not built`);
  test.setTimeout(endpoint ? 600_000 : 120_000);
  const { app, window, userDataDir } = await launch({});
  const id = '01P1C0NTA1NERTEST00000000W';
  let cid = '';
  try {
    const ep = await window.evaluate(
      ([url, m]) =>
        (window as any).api.endpoints.save({
          name: 'local-llm', baseUrl: url, modelId: m, contextLength: 65536,
          server: { start: 'secret-start-command', stop: 'secret-stop-command' }
        }),
      [endpoint ?? 'http://127.0.0.1:9', model]
    );
    const spec = {
      id, name: NAME, labels: [], workspaceSubdir: '', kind: 'container', image: IMAGE,
      authMode: 'endpoint', endpointId: (ep as { id: string }).id, harness: 'pi',
      env: { plain: {}, secretKeys: [] }, mirror: { default: 'on', cleanup: 'delete' }
    };
    cid = await create(window, spec);
    const chip = window.locator('.ws-chip', { hasText: NAME });
    await chip.click();
    const ps = (): string => docker(`exec ${cid} sh -c 'cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null | tr "\\0" "\\n"'`);
    await expect.poll(() => docker(`top ${cid} -o pid,args`), { timeout: 30_000 }).toMatch(/^\d+\s+pi\s*$/m);

    // The endpoint is reachable from inside; the start/stop commands are not there at all.
    expect(ps()).toContain('ANTHROPIC_BASE_URL=http://host.docker.internal:');
    expect(ps()).not.toContain('secret-');
    expect(docker(`inspect ${cid}`)).not.toContain('secret-');
    expect(() => docker(`exec ${cid} sh -c 'echo x > /usr/local/lib/claude-fleet-pi/fleet-extension.mjs'`)).toThrow();
    if (!endpoint) return;

    const dir = path.join(userDataDir, 'state', id, '.claude', 'projects', '-workspace');
    const transcripts = (): string[] => (existsSync(dir) ? readdirSync(dir) : []);
    const text = (): string => transcripts().map((f) => readFileSync(path.join(dir, f), 'utf8')).join('');
    const say = async (msg: string): Promise<void> => {
      await window.waitForTimeout(6_000);
      await window.locator('.terminal-pane:not([aria-hidden="true"]) .terminal-host').click();
      await window.keyboard.type(msg);
      await window.keyboard.press('Enter');
    };
    await say('Call the fleet get_config MCP tool and tell me the workspaceId. Remember the word heron.');
    await expect.poll(text, { timeout: 240_000 }).toMatch(new RegExp(`"assistant".*"text":"[^"]*${id}`));
    const before = transcripts();

    await window.evaluate(async ([c, i]) => {
      await (window as any).api.workspace.stop(c);
      await (window as any).api.workspace.remove(c, { deleteState: false, id: i });
    }, [cid, id]);
    cid = await create(window, spec);
    await chip.click();
    await expect.poll(() => docker(`top ${cid} -o pid,args`), { timeout: 60_000 }).toMatch(/^\d+\s+pi\s*$/m);
    await say('Which word did I ask you to remember? Answer with only that word.');
    await expect.poll(() => text().split('Which word did I ask')[1] ?? '', { timeout: 240_000 }).toMatch(/"text":"\s*\W*heron/i);
    expect(transcripts()).toEqual(before);
    await window.screenshot({ path: path.join(userDataDir, 'pi-container.png') });
    console.log(path.join(userDataDir, 'pi-container.png'));
  } finally {
    await app.close();
    try { docker(`rm -f cf-${id}`); } catch { /* never created */ }
  }
});
