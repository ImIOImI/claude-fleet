// Unit tests for the pure loadout core (#16-followup): parse a loadout folder
// and apply/revert it to a workspace dir. Temp dirs only — no electron.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseLoadout,
  applyLoadoutFiles,
  loadoutFileStatus,
  revertLoadoutFiles,
  applyLoadoutMerges,
  revertLoadoutMerges,
  runLoadoutScripts,
  stripBlock
} from './loadoutCore.js';

let root = '';
let src = '';
let target = '';

async function write(p: string, content: string): Promise<void> {
  await mkdir(join(p, '..'), { recursive: true });
  await writeFile(p, content, 'utf8');
}
async function present(p: string): Promise<boolean> {
  return stat(p).then(() => true).catch(() => false);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'loadout-core-'));
  src = join(root, 'rust-pro');
  target = join(root, 'workspace');
  await mkdir(target, { recursive: true });
  // A loadout folder: loadout.md + a skill + a command + a CLAUDE.md block.
  await write(
    join(src, 'loadout.md'),
    `---
title: Rust Pro
description: Idiomatic Rust.
tags: [skill, rust]
dependencies:
  loadouts: [base-dev]
scripts:
  - label: tools
    run: cargo install cargo-nextest
---
Installs the idiomatic-rust skill and a /clippy command.`
  );
  await write(join(src, 'skills', 'idiomatic-rust', 'SKILL.md'), '# idiomatic rust');
  await write(join(src, 'commands', 'clippy.md'), '# /clippy');
  await write(join(src, 'CLAUDE.md'), 'Run cargo clippy before done.');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('parseLoadout', () => {
  it('reads frontmatter + body; id defaults to folder name', async () => {
    const m = await parseLoadout(src);
    expect(m).toMatchObject({
      id: 'rust-pro',
      title: 'Rust Pro',
      description: 'Idiomatic Rust.',
      tags: ['skill', 'rust']
    });
    expect(m.dependencies?.loadouts).toEqual(['base-dev']);
    expect(m.scripts?.[0]).toMatchObject({ label: 'tools', run: 'cargo install cargo-nextest' });
    expect(m.instructions).toContain('idiomatic-rust skill');
  });

  it('reads version as a string, stringifying a bare YAML number', async () => {
    const v = join(root, 'versioned');
    await write(join(v, 'loadout.md'), '---\ntitle: V\nversion: 1.2.0\n---\n');
    expect((await parseLoadout(v)).version).toBe('1.2.0');
    await write(join(v, 'loadout.md'), '---\ntitle: V\nversion: 2.5\n---\n');
    expect((await parseLoadout(v)).version).toBe('2.5');
    await write(join(v, 'loadout.md'), '---\ntitle: V\nversion: "  "\n---\n');
    expect((await parseLoadout(v)).version).toBeUndefined();
  });

  it('falls back to defaults when frontmatter is missing', async () => {
    const bare = join(root, 'bare');
    await write(join(bare, 'loadout.md'), 'just a body, no frontmatter');
    const m = await parseLoadout(bare);
    expect(m).toMatchObject({ id: 'bare', title: 'bare', description: '', tags: [] });
    expect(m.instructions).toBe('just a body, no frontmatter');
  });
});

describe('applyLoadoutFiles / revertLoadoutFiles', () => {
  it('drops convention files into .claude/ and appends a marked CLAUDE.md block', async () => {
    const rec = await applyLoadoutFiles(src, target, 'rust-pro');
    expect(rec.files.sort()).toEqual(
      ['.claude/commands/clippy.md', '.claude/skills/idiomatic-rust/SKILL.md'].sort()
    );
    expect(rec.claudeMd).toBe(true);
    expect(rec.skipped).toEqual([]);
    expect(await present(join(target, '.claude/skills/idiomatic-rust/SKILL.md'))).toBe(true);
    const cm = await readFile(join(target, 'CLAUDE.md'), 'utf8');
    expect(cm).toContain('<!-- loadout:rust-pro start -->');
    expect(cm).toContain('Run cargo clippy before done.');
    expect(cm).toContain('<!-- loadout:rust-pro end -->');
  });

  it('preserves pre-existing CLAUDE.md content and never clobbers existing files', async () => {
    await writeFile(join(target, 'CLAUDE.md'), '# my project notes', 'utf8');
    await mkdir(join(target, '.claude/commands'), { recursive: true });
    await writeFile(join(target, '.claude/commands/clippy.md'), 'MINE', 'utf8');

    const rec = await applyLoadoutFiles(src, target, 'rust-pro');
    // existing command file is skipped (reported), not overwritten
    expect(rec.skipped).toContain('.claude/commands/clippy.md');
    expect(await readFile(join(target, '.claude/commands/clippy.md'), 'utf8')).toBe('MINE');
    // CLAUDE.md keeps the user's notes AND gains the block
    const cm = await readFile(join(target, 'CLAUDE.md'), 'utf8');
    expect(cm).toContain('# my project notes');
    expect(cm).toContain('<!-- loadout:rust-pro start -->');
  });

  it('uninstall removes exactly the dropped files and strips the block, keeping user content', async () => {
    await writeFile(join(target, 'CLAUDE.md'), '# my project notes', 'utf8');
    const rec = await applyLoadoutFiles(src, target, 'rust-pro');
    await revertLoadoutFiles(target, { files: rec.files, claudeMd: rec.claudeMd }, 'rust-pro');

    expect(await present(join(target, '.claude/skills/idiomatic-rust/SKILL.md'))).toBe(false);
    const cm = await readFile(join(target, 'CLAUDE.md'), 'utf8');
    expect(cm).toContain('# my project notes');
    expect(cm).not.toContain('loadout:rust-pro');
  });

  it('reinstall replaces the block rather than duplicating it', async () => {
    await applyLoadoutFiles(src, target, 'rust-pro');
    await applyLoadoutFiles(src, target, 'rust-pro');
    const cm = await readFile(join(target, 'CLAUDE.md'), 'utf8');
    expect(cm.match(/loadout:rust-pro start/g)).toHaveLength(1);
  });
});

describe('reinstall over a prior install (owned files)', () => {
  it('overwrites files the prior install owned, records them again, and removes ones no longer shipped', async () => {
    const first = await applyLoadoutFiles(src, target, 'rust-pro');
    await writeFile(join(src, 'skills/idiomatic-rust/SKILL.md'), 'v2 skill', 'utf8');
    await rm(join(src, 'commands/clippy.md'));
    await write(join(src, 'skills/new-one/SKILL.md'), 'added in v2');

    const second = await applyLoadoutFiles(src, target, 'rust-pro', first.files);
    expect(second.skipped).toEqual([]);
    expect(second.files.sort()).toEqual(['.claude/skills/idiomatic-rust/SKILL.md', '.claude/skills/new-one/SKILL.md']);
    expect(await readFile(join(target, '.claude/skills/idiomatic-rust/SKILL.md'), 'utf8')).toBe('v2 skill');
    expect(await present(join(target, '.claude/commands/clippy.md'))).toBe(false);
  });

  it('replaces an owned file that was swapped for a symlink instead of writing through it', async () => {
    const first = await applyLoadoutFiles(src, target, 'rust-pro');
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'HOST', 'utf8');
    const dest = join(target, '.claude/commands/clippy.md');
    await rm(dest);
    await symlink(outside, dest);
    await applyLoadoutFiles(src, target, 'rust-pro', first.files);
    expect(await readFile(outside, 'utf8')).toBe('HOST');
    expect((await lstat(dest)).isSymbolicLink()).toBe(false);
  });

  it('overwrites an unowned conflict listed in adopt and records it as owned', async () => {
    await mkdir(join(target, '.claude/commands'), { recursive: true });
    await writeFile(join(target, '.claude/commands/clippy.md'), 'STALE', 'utf8');
    const rec = await applyLoadoutFiles(src, target, 'rust-pro', [], ['.claude/commands/clippy.md']);
    expect(rec.skipped).toEqual([]);
    expect(rec.files).toContain('.claude/commands/clippy.md');
    expect(await readFile(join(target, '.claude/commands/clippy.md'), 'utf8')).not.toBe('STALE');
  });

  it('claims an unowned file that is already byte-identical', async () => {
    await mkdir(join(target, '.claude/commands'), { recursive: true });
    await writeFile(join(target, '.claude/commands/clippy.md'), await readFile(join(src, 'commands/clippy.md')));
    const rec = await applyLoadoutFiles(src, target, 'rust-pro');
    expect(rec.skipped).toEqual([]);
    expect(rec.files).toContain('.claude/commands/clippy.md');
  });

  it('never writes through a dangling symlink at an unowned path', async () => {
    const outside = join(root, 'not-yet.txt');
    await mkdir(join(target, '.claude/commands'), { recursive: true });
    await symlink(outside, join(target, '.claude/commands/clippy.md'));
    const rec = await applyLoadoutFiles(src, target, 'rust-pro');
    expect(rec.skipped).toEqual(['.claude/commands/clippy.md']);
    expect(await present(outside)).toBe(false);
  });

  it('still skips a colliding file the prior install did not own', async () => {
    await mkdir(join(target, '.claude/commands'), { recursive: true });
    await writeFile(join(target, '.claude/commands/clippy.md'), 'MINE', 'utf8');
    const rec = await applyLoadoutFiles(src, target, 'rust-pro', ['.claude/skills/idiomatic-rust/SKILL.md']);
    expect(rec.skipped).toEqual(['.claude/commands/clippy.md']);
    expect(await readFile(join(target, '.claude/commands/clippy.md'), 'utf8')).toBe('MINE');
  });
});

describe('loadoutFileStatus', () => {
  it('classifies new / installed / update / conflict / block against the workspace', async () => {
    expect(await loadoutFileStatus(src, target, [])).toEqual(
      expect.arrayContaining([
        { path: '.claude/skills/idiomatic-rust/SKILL.md', state: 'new' },
        { path: '.claude/commands/clippy.md', state: 'new' },
        { path: 'CLAUDE.md', state: 'block' }
      ])
    );

    const rec = await applyLoadoutFiles(src, target, 'rust-pro');
    await writeFile(join(src, 'skills/idiomatic-rust/SKILL.md'), 'v2 skill', 'utf8');
    const owned = rec.files.filter((f) => f.includes('skills'));
    const status = await loadoutFileStatus(src, target, owned);
    expect(status).toContainEqual({ path: '.claude/skills/idiomatic-rust/SKILL.md', state: 'update' });
    expect(status).toContainEqual({ path: '.claude/commands/clippy.md', state: 'installed' });

    await writeFile(join(target, '.claude/commands/clippy.md'), 'MINE', 'utf8');
    expect(await loadoutFileStatus(src, target, owned)).toContainEqual({ path: '.claude/commands/clippy.md', state: 'conflict' });
  });
});

describe('applyLoadoutMerges / revertLoadoutMerges', () => {
  it('merges settings keys, mcp servers, and hooks; revert removes exactly those, keeping user content', async () => {
    await write(
      join(src, 'settings.json'),
      JSON.stringify({
        statusLine: { type: 'command', command: 'echo hi' },
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }] }
      })
    );
    await write(join(src, '.mcp.json'), JSON.stringify({ mcpServers: { mytool: { command: 'x' } } }));
    // pre-existing user settings (a model + their own hook)
    await write(
      join(target, '.claude', 'settings.json'),
      JSON.stringify({ model: 'opus', hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [] }] } })
    );

    const rec = await applyLoadoutMerges(src, target);
    expect(rec.settingsKeys).toEqual(['statusLine']);
    expect(rec.mcpServers).toEqual(['mytool']);
    expect(rec.hooks).toHaveLength(1);

    const s = JSON.parse(await readFile(join(target, '.claude/settings.json'), 'utf8'));
    expect(s.model).toBe('opus'); // user key preserved
    expect(s.statusLine).toBeDefined();
    expect(s.hooks.PreToolUse).toHaveLength(2); // user's + loadout's
    const mcp = JSON.parse(await readFile(join(target, '.mcp.json'), 'utf8'));
    expect(mcp.mcpServers.mytool).toBeDefined();

    await revertLoadoutMerges(target, rec);
    const s2 = JSON.parse(await readFile(join(target, '.claude/settings.json'), 'utf8'));
    expect(s2.model).toBe('opus'); // user content survives
    expect(s2.statusLine).toBeUndefined();
    expect(s2.hooks.PreToolUse).toHaveLength(1); // back to the user's hook only
    // .mcp.json held only the loadout's server → removed entirely on revert
    expect(await present(join(target, '.mcp.json'))).toBe(false);
  });

  it('skips a colliding settings key / mcp server without overwriting', async () => {
    await write(join(src, 'settings.json'), JSON.stringify({ model: 'sonnet' }));
    await write(join(src, '.mcp.json'), JSON.stringify({ mcpServers: { dup: { command: 'new' } } }));
    await write(join(target, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }));
    await write(join(target, '.mcp.json'), JSON.stringify({ mcpServers: { dup: { command: 'old' } } }));

    const rec = await applyLoadoutMerges(src, target);
    expect(rec.skipped).toEqual(expect.arrayContaining(['settings.json:model', '.mcp.json:dup']));
    expect(rec.settingsKeys).toEqual([]);
    expect(rec.mcpServers).toEqual([]);
    expect(JSON.parse(await readFile(join(target, '.claude/settings.json'), 'utf8')).model).toBe('opus');
    expect(JSON.parse(await readFile(join(target, '.mcp.json'), 'utf8')).mcpServers.dup.command).toBe('old');
  });
});

describe('runLoadoutScripts', () => {
  it('honors `unless` (skip), runs commands, and reports failures', async () => {
    const calls: string[] = [];
    const run = async (cmd: string) => {
      calls.push(cmd);
      if (cmd === 'command -v cargo') return { exitCode: 0, output: '' }; // already present
      if (cmd === 'fail-me') return { exitCode: 1, output: 'boom' };
      return { exitCode: 0, output: 'ok' };
    };
    const res = await runLoadoutScripts(
      src,
      [
        { label: 'install rust', run: 'curl rustup', unless: 'command -v cargo' },
        { label: 'setup', run: 'do-setup' },
        { label: 'broken', run: 'fail-me' }
      ],
      run
    );
    expect(res[0]).toMatchObject({ label: 'install rust', status: 'skipped' });
    expect(res[1]).toMatchObject({ label: 'setup', status: 'ran', exitCode: 0 });
    expect(res[2]).toMatchObject({ label: 'broken', status: 'failed', exitCode: 1 });
    expect(calls).not.toContain('curl rustup'); // unless passed → never ran
  });

  it('resolves a `file` script from the loadout folder', async () => {
    await write(join(src, 'scripts', 'setup.sh'), 'echo hi');
    const res = await runLoadoutScripts(
      src,
      [{ label: 'file script', file: 'scripts/setup.sh' }],
      async (cmd) => ({ exitCode: 0, output: cmd })
    );
    expect(res[0]).toMatchObject({ label: 'file script', status: 'ran' });
    expect(res[0].output).toContain('echo hi'); // the file's contents became the command
  });
});

describe('stripBlock', () => {
  it('removes only the matching id block', () => {
    const t = `head
<!-- loadout:a start -->
A
<!-- loadout:a end -->
<!-- loadout:b start -->
B
<!-- loadout:b end -->
tail`;
    const out = stripBlock(t, 'a');
    expect(out).not.toContain('loadout:a');
    expect(out).toContain('loadout:b');
    expect(out).toContain('head');
    expect(out).toContain('tail');
  });
});
