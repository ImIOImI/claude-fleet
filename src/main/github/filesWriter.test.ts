import { afterEach, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeGithubFiles, writeGithubShim } from './filesWriter.js';

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('writes the helper into the MCP dir and rewrites it in place', async () => {
  dir = mkdtempSync(join(tmpdir(), 'gh-files-'));
  await writeGithubFiles(dir, { tcpPort: 7071 });
  await writeGithubFiles(dir, { tcpPort: 7071 });
  expect(readFileSync(join(dir, 'gh-cred.cjs'), 'utf8')).toContain('fleet/githubToken');
  expect(readdirSync(dir)).toEqual(['gh-cred.cjs']);
});

it('writes an executable gh shim into the host-only shim dir', async () => {
  dir = mkdtempSync(join(tmpdir(), 'gh-shim-'));
  const bin = join(dir, 'github-bin');
  await writeGithubShim(bin);
  await writeGithubShim(bin);
  expect(readFileSync(join(bin, 'gh'), 'utf8')).toMatch(/^#!\/bin\/sh\n/);
  if (process.platform !== 'win32') expect(statSync(join(bin, 'gh')).mode & 0o777).toBe(0o755);
});

it.skipIf(process.platform === 'win32')('never writes through a bin symlink the container planted in its MCP dir', async () => {
  dir = mkdtempSync(join(tmpdir(), 'gh-files-'));
  const mcp = join(dir, 'mcp');
  const outside = join(dir, 'host-dir');
  mkdirSync(mcp);
  mkdirSync(outside);
  symlinkSync(outside, join(mcp, 'bin'));
  await writeGithubFiles(mcp, { tcpPort: 7071 });
  expect(readdirSync(outside)).toEqual([]);
  expect(existsSync(join(outside, 'gh'))).toBe(false);
});
