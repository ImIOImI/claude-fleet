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

  it("keeps kind 'shell' and drops any other kind", async () => {
    mkdirSync(join(root, 'w'));
    writeFileSync(
      join(root, 'w', 'sessions.json'),
      JSON.stringify({
        version: 1,
        nextNum: 3,
        sessions: [
          { id: 'a', name: 'main', createdAt: 1 },
          { id: 'shell-1', name: 'bash · /workspace', createdAt: 2, kind: 'shell' },
          { id: 'b', name: 'x', createdAt: 3, kind: 'browser' }
        ]
      })
    );
    const inv = await readInventory('w');
    expect(inv.sessions.map((s) => s.kind)).toEqual([undefined, 'shell', undefined]);
  });
});
