// Built-in starter seeding (#16-followup). Mocks electron so userData resolves
// to a temp dir (same pattern as claudeJsonSeed.test.ts).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let userDataDir = '';

vi.mock('electron', () => ({
  app: {
    getPath: (which: string) => {
      if (which === 'userData') return userDataDir;
      throw new Error(`unexpected getPath: ${which}`);
    }
  }
}));

const { ensureBuiltinLoadouts, listLoadouts, getLoadout, installLoadout, uninstallLoadout, previewLoadoutAutomations, loadoutFileDiff } =
  await import('./loadouts.js');
const { loadoutDir } = await import('./paths.js');
const { writeWorkspaceManifest, readWorkspaceManifest } = await import('./workspaces.js');

async function present(p: string): Promise<boolean> {
  const { stat } = await import('node:fs/promises');
  return stat(p).then(() => true).catch(() => false);
}

beforeEach(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), 'loadouts-seed-'));
});
afterEach(async () => {
  await rm(userDataDir, { recursive: true, force: true });
});

describe('ensureBuiltinLoadouts', () => {
  it('seeds the built-in starters, including the loadout-author skill', async () => {
    await ensureBuiltinLoadouts();
    const ids = (await listLoadouts()).map((l) => l.id);
    expect(ids).toEqual(
      expect.arrayContaining(['spec-driven', 'conventional-commits', 'loadout-author'])
    );

    const la = await getLoadout('loadout-author');
    expect(la.title).toBe('Loadout Author');
    expect(la.tags).toContain('authoring');
    // It ships a project skill that teaches the loadout format.
    expect(la.files).toContain('.claude/skills/writing-loadouts/SKILL.md');
  });

  it('seeds the committee loadouts (#123): expert-* personas + the manager skill', async () => {
    await ensureBuiltinLoadouts();
    const ids = (await listLoadouts()).map((l) => l.id);
    expect(ids).toEqual(
      expect.arrayContaining(['expert-security', 'expert-perf', 'expert-api-design', 'committee-manager'])
    );

    // Experts ship a settings.json that pre-grants read-only tools (no stall).
    const sec = await getLoadout('expert-security');
    expect(sec.tags).toEqual(expect.arrayContaining(['committee', 'expert', 'security']));
    const secSettings = JSON.parse(
      await readFile(join(loadoutDir('expert-security'), 'settings.json'), 'utf8')
    );
    expect(secSettings.permissions.allow).toContain('Read(**)');

    // The manager pre-grants the fleet-state tools under both keys (#368 alias).
    const mgrSettings = JSON.parse(
      await readFile(join(loadoutDir('committee-manager'), 'settings.json'), 'utf8')
    );
    expect(mgrSettings.permissions.allow).toEqual(['mcp__fleet-state', 'mcp__claude-fleet-state']);

    // The manager ships the run-committee skill that teaches the loop.
    const mgr = await getLoadout('committee-manager');
    expect(mgr.tags).toContain('manager');
    expect(mgr.files).toContain('.claude/skills/run-committee/SKILL.md');
  });

  it('seeds a missing starter without clobbering one the user edited', async () => {
    // User already has an edited spec-driven loadout on disk.
    await mkdir(loadoutDir('spec-driven'), { recursive: true });
    await writeFile(
      join(loadoutDir('spec-driven'), 'loadout.md'),
      '---\ntitle: My Spec Rules\n---\nedited',
      'utf8'
    );

    await ensureBuiltinLoadouts();

    // Edited starter is preserved…
    expect(await readFile(join(loadoutDir('spec-driven'), 'loadout.md'), 'utf8')).toContain(
      'My Spec Rules'
    );
    // …and the newly-shipped one is still seeded.
    expect((await getLoadout('loadout-author')).title).toBe('Loadout Author');
  });
});

describe('install / uninstall with the full apply model (files + merges)', () => {
  it('applies drop files + CLAUDE.md + settings/.mcp/hooks merges, tracks them, and reverts on uninstall', async () => {
    process.env.CLAUDE_FLEET_ROOT = join(userDataDir, 'fleet');
    // Author a loadout exercising every apply path.
    const ld = loadoutDir('test-merge');
    await mkdir(join(ld, 'skills', 'demo'), { recursive: true });
    await writeFile(join(ld, 'loadout.md'), '---\ntitle: Test Merge\nversion: 1.3.0\n---\nbody', 'utf8');
    await writeFile(join(ld, 'skills', 'demo', 'SKILL.md'), '# demo', 'utf8');
    await writeFile(join(ld, 'CLAUDE.md'), 'rule line', 'utf8');
    await writeFile(join(ld, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'x' } }), 'utf8');
    await writeFile(join(ld, '.mcp.json'), JSON.stringify({ mcpServers: { demo: { command: 'y' } } }), 'utf8');
    await writeFile(join(ld, 'hooks.json'), JSON.stringify({ PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'z' }] }] }), 'utf8');

    const wsId = '01WSMERGE0000000000000000A';
    await writeWorkspaceManifest({
      id: wsId, name: 'ws', labels: [], workspaceRoot: '', workspaceSubdir: '',
      kind: 'container', authMode: 'oauth', env: { plain: {}, secretKeys: [] },
      mirror: { default: 'on', cleanup: 'delete' }, createdAt: 1, lastUsedAt: 1
    });

    const res = await installLoadout(wsId, 'test-merge');
    expect(res.installed.merges?.settingsKeys).toContain('statusLine');
    expect(res.installed.merges?.mcpServers).toContain('demo');
    expect(res.installed.merges?.hooks).toHaveLength(1);

    const priv = join(userDataDir, 'fleet', wsId);
    expect(await present(join(priv, '.claude/skills/demo/SKILL.md'))).toBe(true);
    expect(await readFile(join(priv, 'CLAUDE.md'), 'utf8')).toContain('rule line');
    const s = JSON.parse(await readFile(join(priv, '.claude/settings.json'), 'utf8'));
    expect(s.statusLine).toBeDefined();
    expect(s.hooks.PreToolUse).toHaveLength(1);
    expect(JSON.parse(await readFile(join(priv, '.mcp.json'), 'utf8')).mcpServers.demo).toBeDefined();
    expect((await readWorkspaceManifest(wsId))?.installedLoadouts?.[0]).toMatchObject({ id: 'test-merge', version: '1.3.0' });
    expect((await listLoadouts()).find((l) => l.id === 'test-merge')?.version).toBe('1.3.0');

    await uninstallLoadout(wsId, 'test-merge');
    expect(await present(join(priv, '.claude/skills/demo/SKILL.md'))).toBe(false);
    expect(await present(join(priv, '.claude/settings.json'))).toBe(false); // only held loadout content
    expect(await present(join(priv, '.mcp.json'))).toBe(false);
    expect(await readFile(join(priv, 'CLAUDE.md'), 'utf8').catch(() => '')).not.toContain('rule line');
    expect((await readWorkspaceManifest(wsId))?.installedLoadouts).toEqual([]);
  });
});

describe('reinstall (update) over a prior install', () => {
  it('rewrites owned files, keeps ownership of files and merges, and a later uninstall removes everything', async () => {
    process.env.CLAUDE_FLEET_ROOT = join(userDataDir, 'fleet');
    const ld = loadoutDir('test-update');
    await mkdir(join(ld, 'skills', 'demo'), { recursive: true });
    await writeFile(join(ld, 'loadout.md'), '---\ntitle: Test Update\nversion: 2.0.0\n---\nbody', 'utf8');
    await writeFile(join(ld, 'skills', 'demo', 'SKILL.md'), 'v2.0.0', 'utf8');
    await writeFile(join(ld, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'x' } }), 'utf8');
    await writeFile(join(ld, '.mcp.json'), JSON.stringify({ mcpServers: { demo: { command: 'y' } } }), 'utf8');

    const wsId = '01WSUPDATE000000000000000A';
    await writeWorkspaceManifest({
      id: wsId, name: 'ws', labels: [], workspaceRoot: '', workspaceSubdir: '',
      kind: 'container', authMode: 'oauth', env: { plain: {}, secretKeys: [] },
      mirror: { default: 'on', cleanup: 'delete' }, createdAt: 1, lastUsedAt: 1
    });
    await installLoadout(wsId, 'test-update');

    await writeFile(join(ld, 'loadout.md'), '---\ntitle: Test Update\nversion: 2.5.0\n---\nbody', 'utf8');
    await writeFile(join(ld, 'skills', 'demo', 'SKILL.md'), 'v2.5.0', 'utf8');
    await mkdir(join(ld, 'skills', 'followup'), { recursive: true });
    await writeFile(join(ld, 'skills', 'followup', 'SKILL.md'), 'new in 2.3.0', 'utf8');
    const res = await installLoadout(wsId, 'test-update');

    const priv = join(userDataDir, 'fleet', wsId);
    expect(await readFile(join(priv, '.claude/skills/demo/SKILL.md'), 'utf8')).toBe('v2.5.0');
    expect(await present(join(priv, '.claude/skills/followup/SKILL.md'))).toBe(true);
    expect(res.installed).toMatchObject({ version: '2.5.0' });
    expect(res.installed.files.sort()).toEqual(['.claude/skills/demo/SKILL.md', '.claude/skills/followup/SKILL.md']);
    expect(res.installed.merges?.settingsKeys).toEqual(['statusLine']);
    expect(res.installed.merges?.mcpServers).toEqual(['demo']);
    expect((await readWorkspaceManifest(wsId))?.installedLoadouts).toHaveLength(1);

    await uninstallLoadout(wsId, 'test-update');
    expect(await present(join(priv, '.claude/skills/demo/SKILL.md'))).toBe(false);
    expect(await present(join(priv, '.claude/skills/followup/SKILL.md'))).toBe(false);
    expect(await present(join(priv, '.claude/settings.json'))).toBe(false);
    expect(await present(join(priv, '.mcp.json'))).toBe(false);
  });
});

describe('conflicts and adopt', () => {
  it('records unowned conflicts, overwrites them when adopted, and limits diffs to the loadout\'s own files', async () => {
    process.env.CLAUDE_FLEET_ROOT = join(userDataDir, 'fleet');
    const ld = loadoutDir('test-adopt');
    await mkdir(join(ld, 'skills', 'demo'), { recursive: true });
    await writeFile(join(ld, 'loadout.md'), '---\ntitle: Test Adopt\nversion: 2.5.0\n---\nbody', 'utf8');
    await writeFile(join(ld, 'skills', 'demo', 'SKILL.md'), 'v2.5.0', 'utf8');
    const wsId = '01WSADOPT0000000000000000A';
    await writeWorkspaceManifest({
      id: wsId, name: 'ws', labels: [], workspaceRoot: '', workspaceSubdir: '',
      kind: 'container', authMode: 'oauth', env: { plain: {}, secretKeys: [] },
      mirror: { default: 'on', cleanup: 'delete' }, createdAt: 1, lastUsedAt: 1
    });
    const priv = join(userDataDir, 'fleet', wsId);
    await mkdir(join(priv, '.claude/skills/demo'), { recursive: true });
    await writeFile(join(priv, '.claude/skills/demo/SKILL.md'), 'v2.0.0', 'utf8');

    const first = await installLoadout(wsId, 'test-adopt');
    expect(first.installed.conflicts).toEqual(['.claude/skills/demo/SKILL.md']);
    expect(await readFile(join(priv, '.claude/skills/demo/SKILL.md'), 'utf8')).toBe('v2.0.0');

    const d = await loadoutFileDiff(wsId, 'test-adopt', '.claude/skills/demo/SKILL.md');
    expect(d).toEqual({ current: 'v2.0.0', incoming: 'v2.5.0' });
    await expect(loadoutFileDiff(wsId, 'test-adopt', '.claude/settings.json')).rejects.toThrow(/not a file of loadout/);

    const second = await installLoadout(wsId, 'test-adopt', { adopt: ['.claude/skills/demo/SKILL.md'] });
    expect(second.installed.conflicts).toBeUndefined();
    expect(second.installed.files).toEqual(['.claude/skills/demo/SKILL.md']);
    expect(await readFile(join(priv, '.claude/skills/demo/SKILL.md'), 'utf8')).toBe('v2.5.0');
  });
});

describe('install target kinds', () => {
  it('installs only into container workspaces, never a local or remote one', async () => {
    process.env.CLAUDE_FLEET_ROOT = join(userDataDir, 'fleet');
    const ld = loadoutDir('test-kinds');
    await mkdir(ld, { recursive: true });
    await writeFile(join(ld, 'loadout.md'), '---\ntitle: Kinds\n---\nbody', 'utf8');
    const base = { name: 'ws', labels: [], workspaceRoot: '', workspaceSubdir: '', authMode: 'oauth' as const, env: { plain: {}, secretKeys: [] }, mirror: { default: 'on' as const, cleanup: 'delete' as const }, createdAt: 1, lastUsedAt: 1 };
    const remoteId = '01WSREMQTE0000000000000000';
    await writeWorkspaceManifest({ ...base, id: remoteId, kind: 'remote', remote: { url: 'https://h', tier: 'session', login: 'a', checkedAt: 0 } });
    await expect(installLoadout(remoteId, 'test-kinds')).rejects.toThrow(/container workspaces/);
    await expect(previewLoadoutAutomations(remoteId, 'test-kinds')).rejects.toThrow(/container workspaces/);
    expect(await present(join(userDataDir, 'fleet', remoteId))).toBe(false);
  });
});
