import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root = '';
vi.mock('./paths.js', () => ({
  workspaceStateDir: (id: string) => join(root, id),
  assertValidWorkspaceId: () => undefined
}));

const { readInventory } = await import('./sessions.js');

describe('readInventory kind', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inv-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("keeps kinds 'shell' and 'browser' and drops any other kind", async () => {
    mkdirSync(join(root, 'w'));
    writeFileSync(
      join(root, 'w', 'sessions.json'),
      JSON.stringify({
        version: 1,
        nextNum: 3,
        sessions: [
          { id: 'a', name: 'main', createdAt: 1 },
          { id: 'shell-1', name: 'bash · /workspace', createdAt: 2, kind: 'shell' },
          { id: 'b', name: 'x', createdAt: 3, kind: 'browser' },
          { id: 'c', name: 'y', createdAt: 4, kind: 'webview' }
        ]
      })
    );
    const inv = await readInventory('w');
    expect(inv.sessions.map((s) => s.kind)).toEqual([undefined, 'shell', 'browser', undefined]);
  });

  it('keeps a browser tab url only when http(s)', async () => {
    mkdirSync(join(root, 'w'));
    writeFileSync(
      join(root, 'w', 'sessions.json'),
      JSON.stringify({
        version: 1,
        nextNum: 2,
        sessions: [
          { id: 'b1', name: 'app', createdAt: 1, kind: 'browser', url: 'http://app:3000/x' },
          { id: 'b2', name: 'f', createdAt: 2, kind: 'browser', url: 'file:///etc/passwd' },
          { id: 'a', name: 'main', createdAt: 3, url: 'http://app:3000/x' }
        ]
      })
    );
    const inv = await readInventory('w');
    expect(inv.sessions.map((s) => s.url)).toEqual(['http://app:3000/x', undefined, undefined]);
  });
});
