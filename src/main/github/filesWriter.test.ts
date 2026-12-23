import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeGithubFiles } from './filesWriter.js';

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('writes the helper and an executable gh shim, and rewrites them in place', async () => {
  dir = mkdtempSync(join(tmpdir(), 'gh-files-'));
  await writeGithubFiles(dir, { tcpPort: 7071 });
  await writeGithubFiles(dir, { tcpPort: 7071 });
  expect(readFileSync(join(dir, 'gh-cred.cjs'), 'utf8')).toContain('fleet/githubToken');
  expect(readFileSync(join(dir, 'bin', 'gh'), 'utf8')).toMatch(/^#!\/bin\/sh\n/);
  if (process.platform !== 'win32') expect(statSync(join(dir, 'bin', 'gh')).mode & 0o777).toBe(0o755);
});
